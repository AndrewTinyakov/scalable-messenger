# Monitoring

Start these services in the application's Compose project using the same project and environment flags:

```sh
npm ci
docker compose up -d monitoring-access cadvisor redis-exporter postgres-exporter nginx-exporter-api nginx-exporter-ws
set -a; . ./.env; set +a
npm run monitoring:check
```

Naming `cadvisor` starts it despite its opt-in profile. Loading `.env` gives the check the generated Grafana password.

For a named deployment, give the live check that project's Prometheus and Grafana URLs, credentials and replica count. Configure a reachable production notification destination and test delivery. [Live check](../tests/monitoring/check.mjs) · [Notification routing](../deploy/alertmanager/alertmanager.yaml)

## First checks during an incident

Record the incident range in Messenger overview. Status tiles describe its end, while charts can reveal earlier peaks. Check volume and scrape health when a percentile is blank or errors appear to be zero. Keep actuator requests out of product-volume and error panels so polling an idle service cannot create traffic or dilute the ratio. [API error-rule fixtures](../deploy/prometheus/alerts.test.yaml)

Separate absent discovery targets, failed scrapes and application readiness. The repository's minimums reflect Compose. In other deployments, compare against the scheduler's desired count. Publisher polling supplies idle SQL samples while API and processor timing may need an initial operation. [Scrape topology checks](../tests/monitoring/topology.test.mjs)

On Docker Desktop, cAdvisor measures the Linux VM. VM CPU can include other Compose projects, and container working set cannot establish physical host memory pressure. Check macOS host metrics separately when placing a generator there.

Keep user, chat, session, connection and request IDs out of metric labels.

## PostgreSQL and application timing

Automatic entry-point attribution uses existing application contexts so new queries need no per-call names. Leading SQLCommenter tags stay visible in truncated activity text. Unique tags form separate prepared-statement cache entries even when PostgreSQL groups them under one query shape. Keep query text, backend identity and client addresses out of exported series. [SQL activity queries](../deploy/postgres-exporter/queries.yaml) · [SQLCommenter specification](https://open-telemetry.github.io/opentelemetry-sqlcommenter/specifications/)

- Start with the entry point consuming the most query lifecycle time. Concurrent calls can exceed elapsed wall-clock time in aggregate. Query time can include preparation and fetch. A table's percentile may summarize a shorter interval than its call counts.
- Compare pool acquisition with pending borrowers and usage. Usage covers checkout through return, including work outside a transaction. The outbox listener uses a separate connection.
- Hikari acquisition and JDBC setup land in `begin`. PgBouncer can wait for a server connection during the first statement, inside `active`. Commit and rollback observations include completion callbacks. Failed completion can leave durability uncertain.
- Avoid summing query, transaction and pool p99s. Check counts and outcomes before attributing a slow request. Persistent lock-wait and recorder alerts are diagnostic thresholds. Keep user-visible objectives separate.

PostgreSQL waits are scrape snapshots and can miss short waits. Oldest lock-waiting query age starts at query start. Check an activity snapshot and its entry-point tags before tuning locks or pools.

The exported `pg_stat_statements` subset favors cumulative cost. A newly expensive statement may be absent, and a query entering or leaving the subset makes interval totals incomplete. Report churn, deallocations and resets. A targeted reset can leave the global reset timestamp unchanged. The per-scrape cap does not bound series across retention. Query IDs can change on major upgrades. Relate a statement to its entry point through activity and log tags. Digests provide neither duration percentiles nor application failure counts. [Pinned collector](https://github.com/prometheus-community/postgres_exporter/blob/v0.20.1/collector/pg_stat_statements.go) · [PostgreSQL digest documentation](https://www.postgresql.org/docs/current/pgstatstatements.html)

WAL bytes and synchronization statistics have independent reset scopes. Prefer measurement-window deltas. For an isolated test database, `pg_stat_reset_shared('wal')` resets WAL bytes and `pg_stat_reset_shared('io')` resets I/O and synchronization counters. WAL means cover all database work. Preserve custom WAL series when upgrading the exporter. [WAL collection queries](../deploy/postgres-exporter/queries.yaml)

### Install, verify and roll back PostgreSQL observation

Schedule a restart when changing preload libraries or the statement-entry limit. An existing data volume needs the one-shot installer because entrypoint init runs only for a new data directory. The installer can be rerun. [Installation SQL](../deploy/postgres/observability.sql) · [Compose service definitions](../compose.yaml)

1. Recreate PostgreSQL with `docker compose up -d --no-deps postgres`, using the deployment's usual project and environment flags. Wait for health.
2. Run `docker compose run --rm --no-deps postgres-observability-init` and check its exit status.
3. Recreate the exporter using `docker compose up -d --no-deps postgres-exporter`. Roll out the application roles if changing their instrumentation or role names.
4. After the first successful scrape and publisher poll, run `npm run monitoring:check`. Check the initializer and exporter logs if it fails. [Live database checks](../tests/monitoring/check.mjs)

The extension can stay installed during an application rollback. For an exporter rollback that disables digests, restore collector flags and connection configuration together. Preserve statement statistics when troubleshooting.

### Capture a slow plan

Use an isolated dataset. Inlined SQL values and predicates can appear even with separate parameter logging suppressed. Start with reviewed SQL and plain `EXPLAIN`, since `EXPLAIN ANALYZE` executes the statement. Set `POSTGRES_SLOW_PLAN_MS` to a threshold such as `250` and recreate PostgreSQL. A restart retains the old command. Capture plans and entry-point tags, then restore the setting.

## Delivery and Redis diagnosis

RabbitMQ confirmation includes local writing, scheduling and confirmation processing, including resolution after caller cancellation. Processor queue delay overlaps publication timing. SQL chat-lock timing also includes its round trip. Compare counts and timestamps at these boundaries before attributing a delivery tail. [Broker decision](adr/0001-messenger-broker-split.md)

The RabbitMQ quorum commit gauge takes the maximum of each node's current per-queue values. Quiet queues can retain old values. Correlate with confirmation and outbox age. Window peaks, percentiles and fsync duration require separate evidence. [Pinned RabbitMQ collector](https://github.com/rabbitmq/rabbitmq-server/blob/v4.3.5/deps/rabbitmq_prometheus/src/collectors/prometheus_rabbitmq_raft_metrics_collector.erl)

Check pending ACK age when lag rises and applied samples fall away. Only still-pending live messages with an eligible applied ACK enter that histogram. Received-only, dismissed, disconnected and SQL-recovered messages are excluded. Application frame timing and bytes omit rendering, control frames and wire overhead. Check ingress errors for attempts that never reached a gateway.

Subscribe replay counts recipient queue admissions. Continuity replay counts room events before fanout. Neither proves device application. One stale room can cause many reconnects. Compare the last heartbeat Redis accepted with the fleet TTL when a gateway appears to disappear.

### Redis memory and room history

Size Redis maxmemory and container memory together. Leave headroom for object overhead, cluster buffers and the process. Keep `noeviction` to preserve security and admission leases, and keep memory and publication alerts enabled. Refused Redis writes can increase SQL backlog. [Deployment](../compose.yaml) · [Alerts](../deploy/prometheus/alerts.yaml)

The publisher's application configuration sets the room history cap to 1,000 entries. Estimate coverage using the deployed configuration, event rate and payload size. A room can exhaust an entry or byte budget before its time window. The gateway can fall back to SQL with a longer history still in Redis. Correlate fallback, SQL page volume and pending ACK age. [Publisher settings](../kotlin/outbox-publisher/src/main/resources/application.yaml)

For upgrades from before stream byte accounting, coordinate publisher rollout. Resetting old streams can temporarily increase SQL recovery.

## Outbox claim timing

Publication age starts at the producing transaction's start. For group rows it includes ordering waits before claim, and for retries it can include a live lease. It cannot isolate commit-to-claim time. Publication and SQL completion are separate. A retried row can count more than once.

Use claim-wait histograms to narrow down the boundary:

- The `created` basis includes the producer's transaction before commit and any room-order wait. It bounds eligible wait from above.
- The `lease_expiry` basis estimates wait after expiry for user rooms. For a group room, a predecessor can delay eligibility further. Maintenance can erase a retry's timing basis by clearing its lease.
- Claim wait ends when statements start, after connection acquisition. A row eligible before the claim includes acquisition. For overlapping readiness, inspect invalid-wait counts.
- Truncation hides newer rows. After a failed sample, last-known counts can persist while ages grow. Use the maximum across replicas because they observe the same backlog.

Set `$w` to a benchmark stage's duration and evaluate at its end. Compare wait with backlog and inspect transaction phases and pool metrics for claim delays. [Stage metrics collector](../tests/realistic-load/stage-metrics.mjs)

```promql
histogram_quantile(0.99, sum by (le, room_kind, basis) (rate(messenger_outbox_claim_wait_seconds_bucket{job="outbox-publisher"}[$w])))
max by (state) (max_over_time(messenger_outbox_backlog_state_rows{job="outbox-publisher"}[$w]))
```

### Request-level capture

Use JDK 25 to build a minimal JFR configuration. Include claim events for an eligibility investigation, alongside send stages.

```sh
jfr configure --input none --output send-stages.jfc \
  '+messenger.SendStage#enabled=true' '+messenger.SendStage#stackTrace=false' \
  '+messenger.OutboxClaim#enabled=true' '+messenger.OutboxClaimedRow#enabled=true'
```

Mount the file in each processor and publisher replica you need to observe. Add a bounded JVM recording option covering startup, warmup and the measurement:

```text
-XX:StartFlightRecording=name=send,settings=/tmp/send-stages.jfc,filename=/tmp/send-stages.jfr,duration=180s,maxsize=64m,dumponexit=true
```

Copy each recording before recreating its container, then remove the flags and mount. Read it with `jfr print --json --events messenger.SendStage,messenger.OutboxClaim,messenger.OutboxClaimedRow send-stages.jfr`. The stage events carry correlation IDs and omit message bodies, user IDs and credentials. Claim IDs are replica-local.

Use stage start times and preserve separate attempts. Join `event_prepared` to connect request and event IDs. For per-row eligibility, gather recordings from every publisher replica, then:

1. Use `transaction_committed` for the producing request, or `createdAt` as a proxy for other events. For retries, take the later of this time and `previousLeaseUntil`. If maintenance cleared the previous lease, mark readiness unknown.
2. User-room eligibility starts at readiness. For a group anchor, use the later of readiness and the previous event's `outbox_completed` in the same room and next lower publication order. The completion marker is slightly late. For a tail, use the later of readiness and its predecessor's eligibility in the same claim. If a predecessor is missing, mark eligibility unknown.
3. For a row eligible before claim start, measure eligible wait up to the claim start plus `begin`. Compare statements and commit separately. If readiness occurs after claim start, mark it as overlapping and omit eligible wait.

Synchronize clocks before joining processes. Other processes can see a commit before its callback or a publication before the publisher receives the Redis response. Small negative intervals can reflect marker placement or skew. Record incomplete capture windows and overhead.

For a gateway heap or goroutine profile, temporarily set `WS_PPROF_PORT` and read it from inside the intended gateway. For example, with port 6060, use `docker exec "$gateway" wget -qO- http://127.0.0.1:6060/debug/pprof/heap > heap.pb.gz`. Pair the profile with RSS and socket count from the same time and remove the setting afterward.

## Chat feature diagnosis

A falling matched share with high presence transition volume can justify narrower routing. Frequent resyncs point to subscription loss or sequence gaps. Check Redis health, slot migrations and Pub/Sub buffers. [Presence decision](adr/0007-gateway-owned-presence.md)

Read timestamps expire logically before creation-day buckets can be removed. Compare oldest expired age, sample coverage and the cleanup schedule. Distinguish zero backlog from missing scrapes. Range counters can include attempts whose transaction later failed. Read-through reflects cumulative server acceptance and cannot measure individual attention. [Read progress decision](adr/0002-read-progress-and-mutable-history.md)

Mutation lag ends at socket write and cannot establish when a browser rendered the change. Compare HTTP history latency with query plans, then measure rendering and generator placement separately.

## Comparing load and defining objectives

Warm up equivalent builds with matching sessions, fanout, payloads, seed, resources and generator placement. One slow large-group message can dominate recipient-weighted latency but be one sample among many broker commands. Compare volume, failures and backlog beside latency and CPU/I/O. [Load guide](../tests/load/ws/README.md)

Define separate objectives for confirmed admission, terminal SQL outcome and selected-device application. Aggregate timings cannot join one request through retries and fanout. If adding production traces, validate context, bound export queues, count drops and set sampling, access and retention before enabling them.
