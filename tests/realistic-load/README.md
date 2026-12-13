# Realistic messenger load

Use Node 24 and a disposable Compose deployment. Setup and runs leave accounts, chats and messages behind, so prepare fresh fixtures for each candidate and keep the session manifest outside the repository. `node tests/realistic-load/main.mjs --help` lists commands, phases and defaults.

```sh
work="$(mktemp -d)"
project=benchmark--scalable-messenger
node tests/realistic-load/main.mjs plan \
  --profile tests/realistic-load/profiles/smoke.json --seed 1118 --output "$work/plan.json"
node tests/realistic-load/main.mjs setup \
  --plan "$work/plan.json" --manifest "$work/sessions.json" --compose-project "$project"
node tests/realistic-load/main.mjs run \
  --plan "$work/plan.json" --manifest "$work/sessions.json" --report "$work/report.json"
```

Two profiles cover 8,000 users with the same population and per-user activity. `stress-ramp.json` takes 24 minutes from 1,000 users up through six 4-minute stages. Use it to confirm a milestone or find where the system breaks. `stress-peak.json` warms up 3,000 users for 1 minute, then holds 6,000 and 8,000 users for 4 minutes each, about 9 minutes in all. Use it to A/B a change at peak load. Its peak stages run within about 10% of the matching stress-ramp stages, but the database holds fewer messages from earlier traffic, so compare stress-peak runs only with other stress-peak runs.

Setup seeds older history directly in PostgreSQL, without broker traffic. The workload uses headless devices and omits rendering and notifications. [Scoped deletion workload](../scoped-deletion-load/README.md)

For a distributed run, give every generator the same plan and manifest, synchronize clocks and start all shards at one shared future timestamp. Size proxy rate limits for the combined load per source IP. If generator lag or pending HTTP grows with the failure rate, add generator capacity before blaming the stack.

## Benchmark WAL storage

To compare WAL storage, add this override after the regular Compose file when creating a fresh benchmark project. Keep the database data volume on its usual storage and prepare the same fixture for each run. Run this before the setup command above and use the same value of `project` in that command.

```sh
sh scripts/dev-up.sh --prepare-only
project=benchmark--scalable-messenger--host-wal
export BENCHMARK_WAL_DIR="$(mktemp -d)"
chmod 0711 "$BENCHMARK_WAL_DIR"
docker compose -f compose.yaml -f tests/realistic-load/compose.wal.yaml \
  -p "$project" up --build -d --wait
```

PostgreSQL uses this mount when it initializes an empty data volume. Use a fresh host directory for each project. Compose leaves this directory and its WAL files behind on shutdown. The override inherits the normal `fsync` and `synchronous_commit` settings.

## Retries and reconnects

Devices retry the way the web client does. Each device draws jitter from its own generator, seeded by the plan seed, actor and device index, so a seed always produces the same sequence of draws.

- **Sends.** After `RATE_LIMITED`, `ROOM_LIMIT`, `DEPENDENCY_UNAVAILABLE` or `PUBLISH_FAILED`, the device resends the same frame after `min(500·2^f, 30 s) + U(0, 250 ms)`, with `f` capped at 6. It skips the status check and stops when the next wait would end after the 60-second confirmation window. When a confirmation times out or the socket drops, the device checks the send's status. It resends after an `UNKNOWN` answer, at most 3 times, unless the send received a `queued` frame. The broker owns a queued send, so the device never resends it. It polls the send's status `min(10 s·(n+1), 30 s) × U(0.8, 1.2)` after the `queued` frame and after each `UNKNOWN` answer, and counts each poll in `send.queuedPolls`. Like the client, it keeps a queued send pending past the 60-second window and polls until the run's traffic ends. A send still unresolved then counts in `send.queuedUnresolvedAtCutoff`, not as a failed action, and the verification pass checks its status once more. A planned app close leaves a queued send for that verification pass instead of failing it. A transient status-check failure waits `min(30 s·2^(n−1), 120 s) × U(0.8, 1.2)`, within the window for an unqueued send and until traffic ends for a queued one.
- **HTTP.** GETs, `POST …/deletions` and `POST /chats/summaries` retry 3 times after 429, 5xx or a network error. Any method retries 3 times after 429. The wait is `min(30 s, b + U(0, b/2))`, where `b = max(Retry-After, 500·2^n)`.
- **Group subscriptions.** A selected group retries a scoped overload or dependency refusal with the browser’s reconnect backoff. The driver counts each rate limit and allows up to three renewals. Exhausted renewals and unresolved active retries at the end of traffic fail the gate.
- **Unexpected socket close.** The device reconnects after `U(0, c)`, with `c` starting at 2 s and doubling up to 30 s. If no send is pending, it waits a further `U(0, 1 s)` before it subscribes. Then it catches up the selected chat and reconciles its sends, as a planned reconnect does. Closes and reconnects are counted (`socket.unexpectedCloses`, `socket.reconnects`), not reported as failures.
- **Local HTTP slots.** A generator allows 256 in-flight requests per 1,000 users. Requests past that limit queue for a slot like a browser connection pool. A request still queued after 15 s fails as `generatorSaturated`. The report lists these under `generatorSaturation`, apart from `failures`. Any saturation fails the run, because the generator, not the stack, ran out of capacity.

Driver revision 13 chooses reply targets from visible history, cancels delayed pins refreshes when their session ends, and reports rate limits by command when the frame identifies it. Revision 12 introduced the queued-send cutoff behavior above. Revision 11 counted a queued send interrupted by a planned app close as a failed action, and counted a queued send as unresolved at its last poll before the cutoff even if it saved before the cutoff. Their failure and retry counts are not comparable with earlier reports. Revision 10 counted a queued send still unresolved after 60 seconds as a failed action, and its earlier builds resent queued sends. Earlier revisions gave up after two send attempts, refused requests past the local HTTP limit and counted each unexpected close as a failure. `merge.mjs` refuses to merge shards from different revisions.

Raw reports keep fixture IDs and body hashes; keep them private.

Quiet presence probe:

```sh
node tests/realistic-load/presence-probe.mjs "$api" "$ws" "$origin"
```
