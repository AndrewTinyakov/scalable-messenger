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

- The configured rate is a mean. Check scheduled sends over the realized duration, drops and lag together. Send-to-notification latency starts at actual dispatch and excludes the time queued behind a busy generator or socket writer.
- Verify that observed send and recipient counts agree with the workload. Trace observations distinguish receipt from SQL recovery. Join records by request ID and use the socket index to distinguish recipients. Subtract client monotonic offsets for local intervals. Splitting at a server creation timestamp depends on clock alignment and cannot locate SQL commit.
- Treat a failed trace flush or close as uncertain persistence even if the record count is nonzero. Keep the same trace sampling and metrics observation settings when comparing runs.

On Docker Desktop, a native generator goes through published host ports. To measure that path's contribution, compare with a Linux build on the Compose network using the same API and WebSocket proxies, origin, private manifest and load. Mount the binary and inputs read-only. Report generator placement and treat a gain from moving the generator as an environment effect. Use a separate client host for fleet capacity measurements.
