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

Setup seeds older history directly in PostgreSQL, without broker traffic. The workload uses headless devices and omits rendering and notifications. [Scoped deletion workload](../scoped-deletion-load/README.md)

For a distributed run, give every generator the same plan and manifest, synchronize clocks and start all shards at one shared future timestamp. Size proxy rate limits for the combined load per source IP. If generator lag or pending HTTP grows with the failure rate, add generator capacity before blaming the stack.

Raw reports keep fixture IDs and body hashes; keep them private.

Quiet presence probe:

```sh
node tests/realistic-load/presence-probe.mjs "$api" "$ws" "$origin"
```
