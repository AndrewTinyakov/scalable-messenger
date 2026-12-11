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

Raw reports keep fixture IDs and body hashes; keep them private.

Quiet presence probe:

```sh
node tests/realistic-load/presence-probe.mjs "$api" "$ws" "$origin"
```
