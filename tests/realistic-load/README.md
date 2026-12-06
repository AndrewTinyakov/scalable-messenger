# Realistic messenger load

Run `npm ci` at the repository root, use Node 24, and provision a disposable Compose deployment. Setup and runs create persistent accounts, chats and messages. Failed setup can leave partial fixtures. Prepare fresh fixtures for each candidate because history, reads, preferences and membership change during a run. Keep the session manifest private and outside the repository.

Run `node tests/realistic-load/main.mjs --help` for commands, phase requirements and defaults.

## A local smoke run

Use the same Compose project for the public endpoints and PostgreSQL. Adjust the CLI endpoints to match the deployment if it uses alternate ports.

```sh
work="$(mktemp -d)"
node tests/realistic-load/main.mjs plan \
  --profile tests/realistic-load/profiles/smoke.json --seed 1118 --output "$work/plan.json"
node tests/realistic-load/main.mjs setup \
  --plan "$work/plan.json" --manifest "$work/sessions.json" --compose-project messenger-bench
node tests/realistic-load/main.mjs run \
  --plan "$work/plan.json" --manifest "$work/sessions.json" --report "$work/report.json"
```

Setup seeds older messages directly in PostgreSQL so reads start from representative history. That history has no corresponding broker traffic. The workload approximates viewport, dwell and reconnect behavior using headless devices. It omits browser rendering, notifications and full chat deletion. Use the scoped deletion driver for purge completion. [Scoped deletion workload](../scoped-deletion-load/README.md)

## Scaling the generator

Use the stress-ramp profile to find the first bottleneck. Size proxy rates for the combined load arriving from each source IP or NAT, including ticket traffic during reconnects. A falling pass rate alongside growing generator lag, busy time or pending HTTP suggests retesting with more generator capacity before attributing the result to the stack.

For a distributed run, copy the same private plan and manifest to each generator. Synchronize their clocks and compute one future start time on the coordinator, for example `node -p 'Date.now() + 60_000'`. Share that value before starting the shards. For manually assigned shards, split the auth and ticket budgets across processes sharing an IP. In a coordinated local run, explicit rates are aggregate budgets and omitted rates apply per worker.

Sharded correctness checks cover recipients in the sender's shard. Timestamped sends can contribute cross-shard delivery latency, which is sensitive to clock skew. Keep the shard count and generator placement equivalent when comparing runs.

## Reading a report

- Compare offered actions with first writes, wire attempts and durable outcomes. A first write records local transport handoff. Recovery can add attempts and status calls, and an action that failed at runtime can still have a durable effect. Use scheduling lag and pre-write timings to separate generator delay, preparation and connection waits from saved-event latency.
- Inspect omission and truncation counts before drawing conclusions from sampled send or missed-read traces. Read propagation requires a qualifying observer in the selected chat. Aggregate group read positions cannot identify a particular peer. A previously watched peer alone cannot prove that a new presence snapshot arrived.
- Use stage metrics from a Prometheus instance dedicated to the stack. Scrape-based counter increases and gauge maxima can miss short spikes. Keep raw command errors beside subscription refusals, which cover only the subscription handler. A low RPC budget percentile describes calls that started with little time left. Slot refusals and commands that expired before the call fall outside that histogram.
- Check traffic and final verification separately. Final resolve checks assess durable visibility at the run's cutoff. An offline device's local cache and a completed SQL purge require separate evidence. A bounded catch-up failure can indicate a driver recovery limit even while rows remain retrievable.

Verification samples report body mismatches with hashes and retain request, message and other fixture IDs. Keep raw reports private when sharing benchmark results.

Interleave repeated runs with the same driver revision, profile, seed, sidebar workload and diagnostics. Changing sidebar mode changes the HTTP request mix even when the plan is identical. Record application images, CPU, memory pressure, swap and storage latency alongside the report.

For a quiet presence comparison, use the two-account probe with the deployment's API, WebSocket and Origin values. It leaves its accounts and group behind. Close-to-offline latency starts at a clean client close and ends at the watcher's status update. Use `legacy` for the polling build.

```sh
node tests/realistic-load/presence-probe.mjs "$api" "$ws" "$origin" current
```
