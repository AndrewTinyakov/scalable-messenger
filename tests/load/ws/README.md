# WebSocket load driver

Run `go -C tests/load/ws run . -h` for modes, options, defaults and latency gates.

## A repeatable mixed run

Build once from the repository root so compilation stays outside the measurement. Use a dedicated test deployment and disposable users.

```sh
work="$(mktemp -d)"
go -C tests/load/ws build -o "$work/ws-load" .
scenario=tests/load/ws/scenarios/mixed-200.json
"$work/ws-load" -mode mixed -scenario "$scenario" -bootstrap-users 200 \
  -connections 200 -ramp 5 -duration 60s -save-sessions "$work/sessions.json"
"$work/ws-load" -mode mixed -scenario "$scenario" -sessions "$work/sessions.json" \
  -connections 200 -ramp 5 -duration 60s
```

Keep the session manifest private. Reuse its ordered sessions, scenario, connection count, duration and trace sampling for before/after runs. Inspect starting history and keep resource limits and unrelated traffic equivalent.

The mixed examples hold mean offered sends constant while changing fanout. For a fixed recipient workload, match the reported offered notifications per second across runs. Use the community scenario to isolate one large group from the multi-group mix, and save a separate manifest for it. [Scenario files](scenarios)

## Reading results

Check realized sends, drops and generator lag beside latency; send-to-notification latency starts at actual dispatch. Join trace records by request ID, and treat a failed trace flush as incomplete. On Docker Desktop, a native generator goes through published host ports, so report generator placement.
