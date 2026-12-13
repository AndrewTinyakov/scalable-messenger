# Gateway-owned presence with bucketed transition channels

Status: accepted.

Polling charged Redis, the authorization service and sockets for each watched user even when nothing changed. Derive presence from the active connections the gateway already tracks. Each gateway contributes a boolean per user and Redis publishes only account-level transitions. Share sharded bucket subscriptions among subjects so publishing scales across Redis nodes and gateways subscribe only to buckets they need.

## Failure and recovery

Grace on the last active connection avoids offline flicker during reloads. Peers reap a dead gateway's contributions. A writer stops when its registration may have expired, and bucket-local retirement fences prevent a delayed write from bringing a user back online. Bucket leases recover orphaned contributions when registry or index data is lost. Cleanup can lag until a bucket is swept. Periodic rewrites repair contributions rolled back by Redis failover. Presence renewal errors hold or retry writes while sockets stay open. [Tracker guard tests](../../ws/internal/presence/tracker_guard_test.go)

A gap or lost feed makes the affected observations and group counts unknown until the gateway gets fresh snapshots. Fence snapshots by feed generation so a late response from the failed feed cannot restore old data. Resync reads are paced to protect Redis during recovery. [Feed recovery tests](../../ws/internal/presence/feed_recovery_test.go)

Presence and connection admission use separate state. Rebuilding counts after a failed write or identity change is paced so it does not stall new admissions. Until repair reaches a user, an undercount can admit an extra connection or a stale count can refuse one.

## Visibility and fanout

Authorize viewer-subject pairs independently of any one chat. Coarse visibility exposes a last-seen bucket without live transition timing. A denied subject is reported as unavailable. A missing observation can leave the label empty.

Subscribe to the bucket before authorizing a watch so later revocations can fence in-flight results. A membership change rechecks affected pairs because another shared chat can still grant access. During a feed outage a lost revocation relies on grant expiry. An online count also has a roster discovery window before the gateway knows which buckets to subscribe to. Membership events and expiry repair missed revocations there. [Revocation tests](../../ws/internal/presence/revocation_test.go)

Share in-flight visibility checks for the same session and subject set. Collect online count requests for the same chat for up to 2 ms or 32 distinct sessions. The API checks every session and its group membership and reads one roster in the same SQL statement. A group stream lease can outlive a missed removal, so it cannot authorize an online count. When an older API does not support batching, the gateway keeps the batch's reserved capacity and shares one legacy roster call per session among its watches. [API authorization tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/ws/grpc/PresenceTests.kt)

The gateway keeps no completed authorization results for reuse. A shared call has at most `WS_API_TIMEOUT` from the first request, 3 seconds by default. Observed revocations and revalidations separate new checks from older calls. New watches and background renewals also use separate calls so an older renewal cannot answer a new watch. [Gateway authorization tests](../../ws/internal/presence/authorization_test.go)

Share snapshots and coalesce local deliveries to limit fanout for popular subjects. Reserve client watch space for headers and profiles, then fill it with member rows and sidebar peers, with visible peers first within the sidebar. Scope live group counts to small groups. Persist last seen separately so a brief visit can still be visible after Redis loses data.

## Rejected alternatives

- Deduplicated polling still charges for unchanged subjects. Per-socket leases still charge per connection and delay crash detection.
- One channel per user expands subscription and reconnect work. One global channel concentrates transitions on one Redis node.
- A registry with per-gateway inboxes adds a write for each interest change and separates state updates from publication.
- A second WebSocket doubles connections and ties activity to a different transport from chat.
- Persistent group counters multiply writes by every group the subject belongs to.
- A dedicated presence service adds another system to operate before sharded Redis has reached its limit.

## Operations

Presence can move to a separate Redis cluster. The gateway and publisher must use the same presence Redis so revocations reach watchers. Changing the bucket count re-keys state and requires a coordinated migration. Add Redis capacity by moving slots. [Shared bucket fixtures](../../ws/internal/roomname/testdata/presence-buckets.json)

Measure outage recovery and dead-gateway cleanup time in load tests. If recovery is too slow, consider a bounded bucket replay log. If unmatched transitions materially cost Redis CPU or latency, consider targeted routing.
