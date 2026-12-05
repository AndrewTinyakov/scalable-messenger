# Presence load benchmark

Use the same seeded contact lists to compare the polling build (`legacy`) with the gateway-owned build (`current`). The fixed watches make the runs comparable. A real browser's viewport changes which peers it watches. The workload sends no messages. Ticket refresh and optional Prometheus collection can still make HTTP requests. [Presence decision](../../docs/adr/0007-gateway-owned-presence.md)

Run `node tests/presence-load/main.mjs --help` for the seed and run inputs and the scenario list.

## Setup

Start each build in a fresh, separate Compose project with equivalent proxy budgets, one at a time. Both revisions use the same local image tags, so point the legacy project's override at distinct legacy images. Enable monitoring for both if collecting server measurements.

Seed each deployment independently. SQL provisioning avoids hundreds of thousands of public chat-creation requests. Keep the manifest outside the repository with mode 0600. It contains active credentials, and the driver accepts a repository-local path.

Run `smoke` before larger comparisons. For a short comparison, use `quick` and `gateway-kill` after the smoke. Run faults only on disposable deployments. Check the target container's Compose project and service with `docker inspect`. For a Redis fault, confirm it is a primary with `redis-cli ROLE`. The driver uses the supplied container name directly.

## Measurements

Read the report even after a successful exit. The exit code reflects the explicit failure list. Capacity stages can fail in the report, and gateway-kill victim deliveries can be late or missing there, without setting that exit code.

Compare on-time delivery among scored watchers. Connection-order churn can disconnect many watchers around the same time and change the denominator. Check the scored count beside the ratio. Online latency includes the actor's WebSocket handshake. Legacy has no equivalent to current-only activity windows.

Watch for generator event-loop delay and source-port exhaustion before interpreting capacity. A single generator and destination can reach the operating system's ephemeral-port limit first. Redis traffic includes sessions, registration and room activity. Prometheus summaries cover the measured window, and short windows may have no peak rate sample.

See the legacy/current comparison for measured conditions and fault reruns. [November 27 benchmark](../../docs/benchmarks/2026-11-27-presence.md)
