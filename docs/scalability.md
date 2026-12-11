# Gateway capacity

Idle sockets and message fanout cost different things: work depends on group size, how many readers watch active chats and how often they switch views. Treat admission settings as safety bounds and set limits below the first resource that saturates. [Latest subscription design](adr/0006-sidebar-latest-subscriptions.md)

## Scaling the deployment

```sh
export MESSENGER_WS_REPLICAS=4
scripts/dev-up.sh
npm run monitoring:check
```

Persist the replica count in the deployment environment. Existing sockets stay on their original gateway. [Replica-sensitive resilience case](../tests/resilience/gateways.test.mjs) · [Proxy retry policy](../deploy/nginx/ws.conf)

Budget two proxy connections per socket and check file descriptors, TCP memory and source ports on the proxy, gateway and generator hosts.

## Read replicas

```sh
export MESSENGER_DB_REPLICAS=2
scripts/dev-up.sh
```

This starts two streaming standbys and points each API instance at its own replica for user search and for chat state requests whose sequence floors the replica has reached. A replica stops serving once its replayed heartbeat trails the primary by more than `MESSENGER_DB_REPLICA_MAX_STALENESS` (default 2s), and reads fall back to the primary. Watch `messenger_database_replica_staleness_seconds` and `messenger_database_replica_reads_total` by outcome. On a volume created before replication support, `postgres-replication-init` adds the replication role, and the primary reads its access rules from `deploy/postgres/pg_hba.conf`. Each standby keeps a replication slot. If the primary drops or invalidates that slot while the standby runs, the standby turns unhealthy; restart it to rebuild it from a fresh base backup. [Replica design](adr/0005-replica-reads.md)

A request that waits longer than `MESSENGER_API_DB_CONNECTION_TIMEOUT_MS` (default 3000) to acquire a primary connection fails with a retryable 503, so clients back off instead of queueing. A replica-routed read gives up on its replica pool after `MESSENGER_API_REPLICA_DB_CONNECTION_TIMEOUT_MS` (default 500) and falls back to the primary.

PostgreSQL memory and WAL settings come from `POSTGRES_SHARED_BUFFERS` (default 1GB), `POSTGRES_EFFECTIVE_CACHE_SIZE` (4GB), `POSTGRES_WAL_BUFFERS` (64MB), `POSTGRES_COMMIT_DELAY_US` (500), `POSTGRES_COMMIT_SIBLINGS` (5) and `POSTGRES_MAX_WAL_SIZE` (4GB). Size `shared_buffers` to about a quarter of the database host's memory, and calibrate `commit_delay` to half the single 8 kB flush time that `pg_test_fsync` reports on the data volume. Recreate PostgreSQL and its replicas after changing them. [WAL tuning rationale](adr/0005-replica-reads.md)

## Measuring capacity

Pick the driver for the question: the Go driver for controlled fanout, the realistic driver for a browser action mix, and the presence driver for watch activity. Hold deployment, sessions, ramp and workload constant between runs and compare repeated interleaved runs. [Go driver](../tests/load/ws/README.md) · [Realistic load](../tests/realistic-load/README.md) · [Presence load](../tests/presence-load/README.md) · [Monitoring guide](monitoring.md)

Gateway microbenchmarks:

```sh
go -C ws test ./internal/redisroom ./internal/socket -run '^$' \
  -bench 'BenchmarkDecodeLive|BenchmarkOutboundQueueAllocation' -benchmem
go -C ws test ./internal/room -run '^$' -bench . -benchmem
```
