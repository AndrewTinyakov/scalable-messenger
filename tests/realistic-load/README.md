# Realistic messenger load

Use Node 24 and a disposable Compose deployment. Setup and runs leave accounts, chats and messages behind, so prepare fresh fixtures for each candidate and keep the session manifest outside the repository. `node tests/realistic-load/main.mjs --help` lists commands, phases and defaults.

```sh
work="$(mktemp -d)"
node tests/realistic-load/main.mjs plan \
  --profile tests/realistic-load/profiles/smoke.json --seed 1118 --output "$work/plan.json"
node tests/realistic-load/main.mjs setup \
  --plan "$work/plan.json" --manifest "$work/sessions.json" --compose-project messenger-bench
node tests/realistic-load/main.mjs run \
  --plan "$work/plan.json" --manifest "$work/sessions.json" --report "$work/report.json"
```

Two profiles cover 8,000 users with the same population and per-user activity. `stress-ramp.json` takes 24 minutes from 1,000 users up through six 4-minute stages. Use it to confirm a milestone or find where the system breaks. `stress-peak.json` warms up 3,000 users for 1 minute, then holds 6,000 and 8,000 users for 4 minutes each, about 9 minutes in all. Use it to A/B a change at peak load. Its peak stages run within about 10% of the matching stress-ramp stages, but the database holds fewer messages from earlier traffic, so compare stress-peak runs only with other stress-peak runs.

Setup seeds older history directly in PostgreSQL, without broker traffic. The workload uses headless devices and omits rendering and notifications. [Scoped deletion workload](../scoped-deletion-load/README.md)

For a distributed run, give every generator the same plan and manifest, synchronize clocks and start all shards at one shared future timestamp. Size proxy rate limits for the combined load per source IP. If generator lag or pending HTTP grows with the failure rate, add generator capacity before blaming the stack.

## Retries and reconnects

Devices retry the way the web client does. Each device draws jitter from its own generator, seeded by the plan seed, actor and device index, so a seed always produces the same sequence of draws.

- **Sends.** After `RATE_LIMITED`, `ROOM_LIMIT`, `DEPENDENCY_UNAVAILABLE` or `PUBLISH_FAILED`, the device resends the same frame after `min(500·2^f, 30 s) + U(0, 250 ms)`, with `f` capped at 6. It skips the status check and stops when the next wait would end after the 60-second confirmation window. When a confirmation times out or the socket drops, the device checks the send's status. It resends after an `UNKNOWN` answer, at most 3 times, unless the send received a `queued` frame. The broker owns a queued send, so the device polls its status again after `min(10 s·(n+1), 30 s) × U(0.8, 1.2)` until the window ends and counts each poll in `send.queuedPolls`. A transient status-check failure waits `min(30 s·2^(n−1), 120 s) × U(0.8, 1.2)` within the same window.
- **HTTP.** GETs, `POST …/deletions` and `POST /chats/summaries` retry 3 times after 429, 5xx or a network error. Any method retries 3 times after 429. The wait is `min(30 s, b + U(0, b/2))`, where `b = max(Retry-After, 500·2^n)`.
- **Unexpected socket close.** The device reconnects after `U(0, c)`, with `c` starting at 2 s and doubling up to 30 s. If no send is pending, it waits a further `U(0, 1 s)` before it subscribes. Then it catches up the selected chat and reconciles its sends, as a planned reconnect does. Closes and reconnects are counted (`socket.unexpectedCloses`, `socket.reconnects`), not reported as failures.
- **Local HTTP slots.** A generator allows 256 in-flight requests per 1,000 users. Requests past that limit queue for a slot like a browser connection pool. A request still queued after 15 s fails as `generatorSaturated`. The report lists these under `generatorSaturation`, apart from `failures`. Any saturation fails the run, because the generator, not the stack, ran out of capacity.

Reports from driver revision 10 onward use this model. Their failure and retry counts are not comparable with earlier reports, which gave up after two send attempts, refused requests past the local HTTP limit and counted each unexpected close as a failure.

Raw reports keep fixture IDs and body hashes; keep them private.

Quiet presence probe:

```sh
node tests/realistic-load/presence-probe.mjs "$api" "$ws" "$origin"
```
