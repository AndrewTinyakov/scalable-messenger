# Monitoring

Start monitoring in the application's Compose project, with the same project and environment flags:

```sh
npm ci
docker compose up -d monitoring-access cadvisor redis-exporter nginx-exporter-api nginx-exporter-ws
if docker compose config --services | grep -qx postgres-exporter; then docker compose up -d postgres-exporter; fi
set -a; . ./.env; set +a
npm run monitoring:check
```

For a named deployment, pass the check that project's Prometheus and Grafana URLs, credentials and replica count, and test the production notification route. [Live check](../tests/monitoring/check.mjs) · [Alerts](../deploy/prometheus/alerts.yaml) · [Notification routing](../deploy/alertmanager/alertmanager.yaml)

## During an incident

Start from the Messenger overview dashboard over the incident range. A blank percentile or zero errors can mean a missing scrape, so check scrape health and volume first. Keep user, chat, session, connection and request IDs out of metric labels. [Scrape topology checks](../tests/monitoring/topology.test.mjs)

On Docker Desktop, cAdvisor measures the Linux VM, including other Compose projects.

## YugabyteDB

Keep `COMPOSE_FILE` set for both Compose and `npm run monitoring:check`. The local YSQL overlays select the Messenger YugabyteDB dashboard, native scrapes and alerts. The shared Database dashboard still covers jOOQ calls, transaction phases and Hikari pools. PostgreSQL deployments retain their exporter and Messenger PostgreSQL dashboard.

Prometheus reads the master on port 7000, tablet server on 9000 and YSQL on 13000 over a private network. One node has three targets and three nodes have nine. For an external cluster, supply `MESSENGER_YSQL_METRICS_TARGETS` and `MESSENGER_YSQL_METRICS_MINIMUM` as host paths if the [target names](../deploy/yugabyte/cluster/targets.yaml) or [target count](../deploy/yugabyte/cluster/minimum.yaml) differ. Restrict the native ports to trusted monitoring clients.

Compare statement latency with tablet read and write rates and pool wait time. An increase in storage requests per page can exhaust the API pool even on one node. A missing scrape or an idle interval can leave a duration panel blank. Check the component health panel first.

## PostgreSQL

SQLCommenter tags attribute queries to their application entry point. Start with the entry point using the most query time, then compare pool acquisition, transaction phases and lock waits before tuning. [SQL activity queries](../deploy/postgres-exporter/queries.yaml)

To enable statement statistics on an existing data volume:

1. `docker compose up -d --no-deps postgres` and wait for health.
2. `docker compose run --rm --no-deps postgres-observability-init`.
3. `docker compose up -d --no-deps postgres-exporter`.
4. `npm run monitoring:check` after the first scrape.

[Installation SQL](../deploy/postgres/observability.sql)

To capture slow plans on an isolated dataset, set `POSTGRES_SLOW_PLAN_MS` (for example `250`), recreate PostgreSQL, then restore the setting. Logged plans can contain inlined values.

## Delivery and Redis

Compare counts and timestamps at each boundary (broker confirmation, processor queue, SQL chat lock, outbox claim, Redis publication, pending ACK age) before attributing a delivery tail to one stage. [Send decision](adr/0001-durable-send-pipeline.md) · [Recovery decision](adr/0002-live-rooms-and-sequence-recovery.md)

Keep Redis on `noeviction` and size `maxmemory` below container memory with headroom. Room history can run out of entries or bytes before its time window, which pushes recovery to SQL. [Publisher settings](../kotlin/outbox-publisher/src/main/resources/application.yaml)

## Redis

The Messenger Redis dashboard covers cluster state, slots, roles, eviction policy, server and client command latency, memory, evictions, hit ratio, clients and replication. The session cache revocation guarantee assumes `noeviction`, one primary per slot and retained fences, so evictions, a policy other than `noeviction`, memory above 95 percent and a down replica link are critical alerts. Memory above 80 percent is a warning that keeps firing while memory crosses 95 percent, and Alertmanager suppresses it on an instance whose critical memory alert is firing. [Session cache decision](adr/0008-session-validation-cache.md)

The exporter reads `INFO`, cluster state and per-command latency statistics from each node. `redis_instance_info` carries `role` and `maxmemory_policy`. `redis_commands_latencies_usec_bucket` measures execution inside Redis and excludes the network.

The API and outbox publishers record Lettuce command latency as `lettuce_command_completion_seconds` by `command` and `remote` node. Buckets run from 0.5 milliseconds to 2.5 seconds. The local address tag and first-response timer are dropped. Spring's Lettuce observation separately records `lettuce_seconds` by `db_operation` and `error`, which counts failed and timed-out commands. With `MESSENGER_SESSION_CACHE_TTL=0s`, the API sends Redis commands only for revocation fences, so its client series can be absent.

API p99 against the session cache budget, for a window `$w`:

```promql
histogram_quantile(0.99, sum by (le, command) (rate(lettuce_command_completion_seconds_bucket{job="api"}[$w])))
```

Compare it with the server p99 for the same command. A slow client with a fast server points at the network, the client's event loop or API CPU.

Outbox claim wait by room kind and basis, for a window `$w`:

```promql
histogram_quantile(0.99, sum by (le, room_kind, basis) (rate(messenger_outbox_claim_wait_seconds_bucket{job="outbox-publisher"}[$w])))
max by (state) (max_over_time(messenger_outbox_backlog_state_rows{job="outbox-publisher"}[$w]))
```

## Presence authorization

`messenger_ws_presence_authorization_requests_total` counts gateway grouping decisions by `operation` and `result`. A `miss` creates a request group, `coalesced` joins an identical in-flight request, and `hit` adds a distinct session to an open roster batch. Compare the rate of these decisions with presence command queue wait and API gRPC call volume. Fallback to older APIs can produce extra unary calls during rollout. [Presence decision](adr/0007-gateway-owned-presence.md)

## Session validation cache

`messenger_auth_session_cache_lookups_total` counts validated sessions by `outcome`: `hit` came from Redis, `miss` read PostgreSQL, and `coalesced` joined another validation's in-flight PostgreSQL read. A validation fenced by a revocation never joins. `messenger_auth_session_cache_join_timeouts_total` counts coalesced validations that stopped waiting at `MESSENGER_SESSION_CACHE_JOIN_TIMEOUT` or ahead of the caller's gRPC deadline and read PostgreSQL themselves; a rising count means the shared reads are slow. `messenger_auth_session_cache_fills_total` counts fills Redis `accepted` or `rejected`; rejections follow revocation fences, expired fill deadlines and primary changes. `messenger_auth_session_cache_redis_failures_total` counts failed or timed-out Redis calls by `operation` (`lookup`, `fill`, `eviction`, `fence`), including fill replies other than accepted or rejected. Fence failures roll back the revocation. `messenger_auth_session_cache_breaker_opened_total` and `messenger_auth_session_cache_breaker_skipped_total` show when an instance stopped calling Redis and validated against PostgreSQL instead.

The Session cache row on the Redis dashboard plots these series. `MessengerSessionCacheBreakerOpened` fires when an instance's breaker opens. [Cache decision](adr/0008-session-validation-cache.md)

## Command processor dependency pauses

When PostgreSQL or another dependency is unavailable, a command consumer pauses and holds its deliveries instead of spending their delivery attempts. `messenger_command_dependency_paused_consumers` counts consumers holding deliveries through an outage, by `kind`. It stays raised across retries from the first outage pause until processing succeeds or the consumer exits. Saturation that persists past its configured limit counts as an outage here. `messenger_command_dependency_pauses_total` counts pauses taken, and `messenger_command_dependency_outage_seconds` (`_count`, `_sum`, `_max`) times each hold from the first failure until processing resumes. `messenger_command_consumed_total{outcome="dependency_unavailable"}` counts commands that failed on the unavailable dependency and were held instead of retried.

The backend dashboard shows paused consumers next to the send transaction stages. `MessengerCommandConsumersPaused` is critical once any consumer stays paused for two minutes, because sends wait in their queues until the dependency recovers.

## Request-level capture

Record send stages and outbox claims with JFR on the processors and publishers you need:

```sh
jfr configure --input none --output send-stages.jfc \
  '+messenger.SendStage#enabled=true' '+messenger.SendStage#stackTrace=false' \
  '+messenger.OutboxClaim#enabled=true' '+messenger.OutboxClaimedRow#enabled=true'
```

```text
-XX:StartFlightRecording=name=send,settings=/tmp/send-stages.jfc,filename=/tmp/send-stages.jfr,duration=180s,maxsize=64m,dumponexit=true
```

Read with `jfr print --json --events messenger.SendStage,messenger.OutboxClaim,messenger.OutboxClaimedRow send-stages.jfr`. `event_prepared` joins request and event IDs. Synchronize clocks before joining recordings from several processes.

For a gateway profile, set `WS_PPROF_PORT` temporarily and read from inside the container, for example `docker exec "$gateway" wget -qO- http://127.0.0.1:6060/debug/pprof/heap > heap.pb.gz`.
