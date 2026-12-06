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

## Measuring capacity

Pick the driver for the question: the Go driver for controlled fanout, the realistic driver for a browser action mix, and the presence driver for watch activity. Hold deployment, sessions, ramp and workload constant between runs and compare repeated interleaved runs. [Go driver](../tests/load/ws/README.md) · [Realistic load](../tests/realistic-load/README.md) · [Presence load](../tests/presence-load/README.md) · [Monitoring guide](monitoring.md)

Gateway microbenchmarks:

```sh
go -C ws test ./internal/redisroom ./internal/socket -run '^$' \
  -bench 'BenchmarkDecodeLive|BenchmarkOutboundQueueAllocation' -benchmem
go -C ws test ./internal/room -run '^$' -bench . -benchmem
```
