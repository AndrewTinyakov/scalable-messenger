# Gateway capacity

Measure long-lived idle sockets and message fanout separately. The same socket count can generate very different work depending on group size, the share of readers watching active chats and the rate at which they change views. Use the admission settings as safety bounds. Set deployment limits below the first resource that saturates under the intended load, with room for reconnects and pending upgrades.

Latest-subscription cost varies with watched windows and updates to those windows. A large membership population alone cannot predict it. Correlate rising `auth_retry` outcomes with authorization RPCs and handler pressure before attributing delayed previews to delivery workers. [Latest subscription design](adr/0006-latest-subscriptions.md)

## Scaling the deployment

From the repository root, apply the replica count and run monitoring against that deployment:

```sh
export MESSENGER_WS_REPLICAS=4
scripts/dev-up.sh
npm run monitoring:check
```

Persist the same replica count in the deployment's environment for future Compose runs. If using `docker compose up -d --scale ws=4 ws ws-proxy`, also give the monitoring and resilience suites the expected count and deployment environment. Existing sockets stay on their original gateway, so inspect per-gateway occupancy after the change. [Replica-sensitive resilience case](../tests/resilience/gateways.test.mjs)

The WebSocket proxy retries application 503 upgrade responses, including when a gateway is full or draining. Shared Redis admission failures use HTTP 500 because retrying on another gateway would hit the same dependency and could remove otherwise healthy gateways from rotation. Check ingress and gateway telemetry together when upgrades are failing. [Proxy retry policy](../deploy/nginx/ws.conf)

Budget two proxy connections per socket and check file descriptors, TCP memory and port availability on the proxy, gateway and generator hosts. Behind a shared NAT, upgrades, authentication and ticket requests can reach one source-IP budget even with several generators. Check the effective ingress configuration before testing a bigger ramp. Increasing gateway worker counts can move waiting to RabbitMQ, Redis or authorization RPCs. Watch downstream pressure before using a larger pool to compensate for a queue.

## Measuring a capacity envelope

Start with idle, then hold sockets and group membership constant while changing offered messages per second. Vary recipient fanout separately. Repeat with readers that stop consuming and with one gateway unavailable. A short slow-reader run can fit entirely in TCP buffers and miss the pressure condition. Use a disposable project and check the target gateway before a drain. Restore it after the run. [Load driver](../tests/load/ws/README.md)

A possible two-replica matrix explores idle plateaus of 1,000, 5,000 and 10,000 sockets per node, then groups of 1,000, 5,000 and 10,000 recipients at 1, 10 and 50 messages/s. These are proposed workloads. Prepare enough distinct users for the per-user connection limit and check actual socket distribution on each node. A run can hit source-port or generator CPU limits before the gateway limit.

For example, after preparing a private manifest for 20,000 sockets and sizing ingress to sustain 100 ticket and upgrade requests/s, allow extra startup time beyond the theoretical 200-second ramp:

```sh
go -C tests/load/ws run . -mode idle -sessions "$capacity_sessions" \
  -connections 20000 -ramp 100 -setup-timeout 10m
```

Run a clean warmup, and record resource limits, generator placement, planned and realized load, connection distribution and the first limiting resource. If the generator is limiting, split the load across hosts. For before/after runs, hold deployment, sessions, ramp, and workload constant. Prefer comparing repeated interleaved runs to attributing a single change in p99.

For local resource checks, use metrics observation with a dedicated project. Unrelated traffic invalidates a cleanup comparison against the pre-run baseline. Gauge samples can miss brief peaks and fleet totals can obscure a single socket's queue. Go can retain allocated memory after queues and sockets return to baseline. During sustained runs, compare backlog, saved-event latency, confirmation timing, replay and SQL fallback with CPU, RSS and I/O. Consider partitioning the Redis feeds only if profiles put dispatch saturation on the critical path. [Monitoring guide](monitoring.md)

Use the Go driver's seeded group workloads to compare fanout at a controlled send rate, the realistic Node driver for a synthetic browser action mix, and the presence-only driver to isolate watch activity. The realistic driver's think time and dwell standardize the offered workload across runs. A scenario's configured size alone gives no capacity estimate. [Realistic load](../tests/realistic-load/README.md) · [Presence load](../tests/presence-load/README.md)

## Recorded measurements

Local Go microbenchmarks ran once for one second on an Apple M3 Pro, comparing the original working tree with its allocation changes. They isolate named operations from deployment throughput.

| Operation | Before | After |
| --- | ---: | ---: |
| Allocate a 128-item outbound queue | 41,072 B/op | 2,416 B/op |
| Decode a live Redis envelope | 13,896 ns/op | 7,913 ns/op |
| Decode a live Redis envelope, bytes | 10,005 B/op | 4,826 B/op |
| Decode a live Redis envelope, allocations | 251 allocs/op | 144 allocs/op |

Rerun the microbenchmarks with the same Go version and settings when comparing changes. The room benchmarks use fake Redis stores to isolate fanout and position-sweep bookkeeping. Use a live Redis Cluster workload for network, Redis and broker costs.

```sh
go -C ws test ./internal/redisroom ./internal/socket -run '^$' \
  -bench 'BenchmarkDecodeLive|BenchmarkOutboundQueueAllocation' -benchtime=1s -count=1
go -C ws test ./internal/room -run '^$' -bench . -benchmem
```

The following isolated smokes used two gateways, four sockets, Go's race detector and metrics observation:

| Workload | Confirmed sends | Unique notifications | Observed behavior |
| --- | ---: | ---: | --- |
| Idle, 3s | 0 | 0 | All four sockets stayed connected |
| Fanout, 5s at 3/s | 15 | 60 | All four readers received every message |
| Reconnect, 8s at 3/s | 22 | 88 | Two sockets reconnected and resumed delivery |
| Slow reader, 16s at 18/s | 287 | 861 | All three healthy readers received every message |

The runs reported zero errors and zero missing healthy notifications. Connection, room, membership and queue gauges returned to zero after cleanup. These small runs establish behavior at the tested load. See the dated reports for the conditions and limits of larger experiments. [November 21 campaign](benchmarks/2026-11-21.md) · [November 26 campaign](benchmarks/2026-11-26.md) · [November 27 presence comparison](benchmarks/2026-11-27-presence.md)
