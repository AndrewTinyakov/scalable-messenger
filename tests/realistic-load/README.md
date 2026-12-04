# Realistic messenger load

Run `npm ci` at the repository root. Use Node 24 and a disposable local `messenger-bench` stack. The driver registers fresh accounts, creates chats and writes messages. It leaves those fixtures in the database. A failed setup can leave partial fixtures. The existing Go and feature drivers are independent.

## Plan and run

`smoke` has 20 users and two minutes of traffic, with a higher chance of rare actions. `users-200` and `users-1000` run for ten minutes. The profiles control persona shares, `devicesPerUser`, friend clusters, `groupsPerUser` and group sizes (`{min,max,share}`), history depth, lognormal session and visit lengths, burst sizes, text lengths, and feature rates. The largest profile includes two groups of at least 200 members.

```sh
work=/tmp/messenger-bench-1118/realistic-load
mkdir -p "$work"
umask 077

node tests/realistic-load/main.mjs plan \
  --profile tests/realistic-load/profiles/smoke.json --seed 1118 \
  --output "$work/smoke-plan.json"

node tests/realistic-load/main.mjs setup \
  --plan "$work/smoke-plan.json" --manifest "$work/smoke-sessions.json" \
  --compose-project messenger-bench --auth-rate 16

node tests/realistic-load/main.mjs run \
  --plan "$work/smoke-plan.json" --manifest "$work/smoke-sessions.json" \
  --report "$work/smoke-report.json" --auth-rate 16
```

Run from the repository root. `--compose-project` names the stack whose `postgres` service receives the seeded history; it defaults to `messenger`. The example's `--auth-rate 16` needs a stack whose API proxy allows it (see Limits). The API defaults to `http://localhost:8081/api`, the WebSocket to `ws://localhost:8082/ws`, and the browser origin to `https://messenger.localhost`, matching Compose's default `MESSENGER_CLIENT_ORIGIN`. Override these with `--api`, `--ws`, and `--origin`. All three URLs must address the loopback interface: `localhost`, a `.localhost` name, `127.0.0.1` or `[::1]`.

The planner reads only the profile and seed. It writes the full population, device assignments, chat membership, seed history and sorted timed actions. It writes to stdout when `--output` is absent. The runner rebuilds the plan and checks its fingerprint against the manifest. Earlier sends are referenced by action ID. Other actions can refer to a position in the device's history window. Wire request IDs, account IDs and cookie values are fresh for each fixture set. Use fresh setup for each comparison because running changes read positions, history, preferences and membership. If you must reuse a manifest, logout/login can change its cookie and leave the old manifest stale.

The default run mode, `--sidebar-repair batched`, follows the browser's dirty-row repair workload. Use `run --sidebar-repair historical` for the previous sidebar workload, including its per-row detail requests and its handling of stale markers. Both modes use the same forward, send and presence recovery. The switch applies to each worker and leaves plan files and manifest fingerprints byte-for-byte compatible. Reports record `sidebarRepair` and the merge rejects mixed modes. Older v2 reports without this field use `historical`.

Setup uses register/login, group creation and the first direct send. It bulk-copies older messages into Postgres in one transaction, updates the chat sequences and activity, and checks the target chats' starting sequences. Fixture rows bypass the broker and don't produce live events. Credentials and cookies are written to a mode-0600 file outside the repo. Reports contain counts, timings and fixed error codes.

## Stress ramp

`stress-ramp` finds what breaks first. Its 8,000 users join in six stages: 1,000, 2,000, 3,000, 4,500, 6,000 and 8,000, four minutes apart, over 24 minutes. A profile's `ramp.stages` lists each stage's start and cumulative user count. With a ramp, persona `sessions` and `timing.secondaryUse` count sessions per `ramp.periodMs`, so each user keeps the same activity rate whenever they join. The top stage is about eight times the `users-1000` load.

The report adds `metrics.stages`, with the latencies, statuses, counts and failures recorded during each stage, and the run prints one line per stage. Driver queue limits grow by one step for every 1,000 users. The `generator.*` histograms record the driver's timer delay, event-loop busy percentage and in-flight HTTP requests. Use them to tell a saturated driver from a slow server. A stress run is expected to fail its pass criteria once something breaks. Raise the stack's connection, ticket, upgrade and auth limits for the test IP, or the proxy breaks first.

## Send and read diagnostics

The report samples about one in 128 request IDs. Use `--sample-every 1` for a small smoke test. Each sample records the local dispatch, any retry, the gateway's `queued` receipt, the sender's first live `message_saved`, gateway errors, processor rejections, and status lookups. A status lookup records its duration and distinguishes saved, rejected, unknown, missing and failed responses. It also records whether the lookup ran during traffic or final verification. A live save can appear after status confirms it. `sentAtMs` is relative to traffic start and event times are relative to dispatch, both measured with the driver's monotonic clock. Each shard retains up to 1,024 sampled requests and 16 events per request. A merged report retains the earliest 1,024 samples. Check `omitted` and `dropped` before interpreting the sample.

A send waits up to eight seconds for a terminal frame per attempt. A disconnect or a retryable gateway error can prompt an earlier status check. A publish result of `PUBLISH_UNKNOWN` gives the original save time to arrive. An explicit `UNKNOWN` status permits one retry with the original request ID and payload, after a 250 ms delay and when the device is connected. The wait for a connection is bounded by the eight-second recovery window, and app close cancels the retry. A saved or rejected status settles the request. A failed or incomplete status lookup fails the action and final verification can still reconcile it. Gateway errors, including errors whose sends later save, remain raw failures.

The plan still offers the same actions for a given profile and seed. Successful handoffs to the socket are counted in `send.wireAttempts`, including the subset counted in `send.retries`. `send.statusRequests` counts traffic status calls before any HTTP transport retry, and `send.confirmationTimeouts` counts attempts that waited the full eight seconds. Only the initial attempt contributes to `send.wireSchedulingLag`. A run can offer more wire requests than an earlier driver replaying the same plan, both because overlapping actions can reach their intended chat and because recovery can add send attempts, status lookups and watch resets.

A send that starts disconnected or needs its first socket after preparation has up to eight seconds from the original due time to attempt its first write. That deadline includes preparation. `send.initialSocketWait` measures time in the connection waiter. `send.initialSocketTimeouts` counts first attempts that miss the deadline, including when preparation runs past it. App closure or run termination cancels the wait. The driver registers the request when it can attempt the first write.

A confirmed read without a qualifying observation still fails if an eligible peer stayed in its original selection for at least five seconds. A valid `/state` response applies its read positions as soon as it arrives for the original selection, even while history is loading. A sampled missing check records the POST confirmation time, peer history state at dispatch and the first five seconds of read hints, state requests and responses, recovery hints and selection changes. The driver retains up to 2,048 outstanding timelines with eight peers and 12 events per peer. Reports include up to 20 missed-read samples per worker. Check the omission and truncation counters when interpreting gaps.

Pass `--prometheus http://localhost:9090` to a single-process run, a worker coordinator, or a manual merge to add `serverMetrics.stages`. The collector runs after verification and queries the planned traffic window of each stage, or one window for a fixed profile. It records gateway worker and queue pressure, RabbitMQ publication timings and queue depths, API SQL and pool timings, command processing and commit timings, and outbox backlog and publication. Prometheus combines histogram buckets across replicas before estimating p99. Counter increases are scrape-based estimates. Gauge peaks use five-second steps, and RabbitMQ queues and shared outbox gauges use replica maxima to avoid double counting. Short bursts can fall between scrapes. Empty series indicate missing data, null values indicate undefined observations, and query failures appear alongside results. Use a Prometheus instance dedicated to the stack under test so the queries cover the offered workload.

The stage report shows subscription refusals by reason under `messenger_ws_subscription_refusals_total.increase`. `user_limit` is per-user subscription admission, `auth_slots` and `final_auth_slots` are contention for authorization slots, and `room_limit` covers socket room limits and local room coordinator capacity. These estimates count refusals in the subscription handler. Compare them with driver error frames, which also cover limits outside that handler.

For group subscription authorization, `messenger_ws_group_authorization_budget_seconds` reports the number of RPC starts and p01 and p99 of the effective deadline budget at those starts. The `kind` and `phase` labels separate `subscribe` and `subscribe_many`, and the initial check and final recheck. Low p01 values indicate that some calls started with little time left. The histogram estimates percentiles up to 60 seconds. Slot refusals and commands that expire before the call contribute no budget sample.

Group subscriptions and latest channel authorization share each gateway's authorization slots, and latest authorization leaves a quarter of them, at least one, to subscriptions. `messenger_ws_authorization_slot_hold_seconds` reports, by `path`, the number of releases, the p99 hold time and `releasedSlotSecondsPerSecond`. That value is the total duration of holds that ended during the stage, across every gateway, divided by the stage length. It counts a long hold entirely in the stage where it was released, so it approximates average occupancy only when holds are short compared with the stage. `subscribe` holds one slot through both checks; `subscribe_many_initial` and `subscribe_many_final` hold one each. `messenger_ws_authorization_slots_held.peak` is the highest scraped holder count of any gateway during the stage, per path, so it can miss peaks between scrapes. `messenger_ws_latest_authorization_slot_wait_seconds` counts sidebar slot waits by result: `acquired`, `expired` at the API timeout or `cancelled` with the socket. A rising `expired` count with the latest path near its share indicates sidebar starvation, while subscription refusals indicate pressure on the reserve. The reserve protects subscriptions only from the sidebar: subscription workers still compete with one another for the remaining slots, so `auth_slots` and `final_auth_slots` refusals can continue when more subscriptions authorize at once than the reserve and idle sidebar slots allow. With `WS_MAX_GROUP_AUTHS=1`, both paths share the single slot without a reserve.

## Several processes or machines

One Node process saturates at about 6,000 users. `run --workers N` splits the run across N local processes. Each worker owns the users whose index modulo N is its shard: it opens their connections and runs only their actions. The coordinator starts every worker at the same wall-clock time, divides the auth and ticket rates between them and merges their reports into `--report`.

To spread load over machines, copy the plan and manifest to each machine. Pick a start time a little in the future, then run each shard against the same stack:

```sh
node tests/realistic-load/main.mjs run --plan plan.json --manifest manifest.json --report shard-0.json \
  --shard 0/2 --start-at 1795200000000 --remote --api https://chat.example.com/api --ws wss://chat.example.com/ws --origin https://chat.example.com
node tests/realistic-load/main.mjs merge --report report.json shard-0.json shard-1.json
```

`--remote` allows endpoints other than localhost. Divide `--auth-rate` and `--ticket-rate` by the shard count yourself. Machine clocks must be synchronized, because cross-shard delivery latency is measured from the first write attempt time stamped into ordinary and direct sends in sharded runs.

The merged latencies and counts are exact sums of the workers' histograms. `merge` rejects different plans, start times or driver revisions. Reports from this driver use `driverRevision: 8`. Earlier v2 reports without that field use revision 1 and can still be merged with each other. Correctness counters, such as missing recipients and read propagation, cover recipients in the sender's own shard. A recipient in another shard can contribute delivery latency for stamped sends. Missing-delivery checks cover the sender’s own shard. A reply whose parent message belongs to another shard quotes the latest message in that chat instead.

## Files

- `plan.mjs` turns a profile and seed into the plan. Client timings around a chat visit are named in its `CLIENT` table.
- `setup.mjs` registers accounts, creates chats and seeds history.
- `run.mjs` replays the plan, resolves references to earlier sends and checks the results.
- `device.mjs` is one signed-in client device: socket, selected chat, cached history and refreshes.
- `transport.mjs` holds HTTP, WebSocket and measurement helpers; `schedule.mjs` is the open-loop scheduler.
- `merge.mjs` adds shard reports together.

## Client flows

HTTP paths below are relative to `/api/v1`. Chat paths are relative to `/chats/{id}`. Authenticated requests use the session cookie and user/device headers. Writes carry the CSRF header and origin. The request timings leave room for client-side dwell and renewals, and the runner starts each planned action independently.

| Flow | Requests and frames |
| --- | --- |
| Open app | `GET /auth/session`, then `GET /chats?limit=100` and `POST /auth/ws-ticket` in parallel. Upgrade with the `messenger`, `messenger-command-errors.v1` and signed ticket subprotocols, then reset `watch_presence` to the loaded direct peers. Debounce the first latest `watch` by 250 ms. |
| Browse sidebar | Send one latest `watch` with the visible groups' `group:<id>:latest` channels when the set changes, without renewal. Apply usable latest previews locally and add skipped values to an unread estimate. Settle an estimate with `GET /chats/{id}` after 5 seconds of quiet. Dirty loaded rows coalesce into one `POST /chats/summaries` in flight per device, with up to 100 distinct IDs. A bodyless stale item queues a repair and leaves the unread count alone until a newer response installs. Revocation drops that row's pending work. Chat creation, history, membership and revocation hints refresh the directory. |
| Open chat | Keep a confirmed group stream lingering for up to 2 minutes (at most 3, dropped above 3 messages a second over 10 s) and reuse it when the chat reopens; leave other selections with `unsubscribe`. Otherwise send prior `dismissed` if present, then `subscribe_many` with one selection and its SQL baseline and Redis cursor. Load `GET /messages?limit=50` or restore a saved around-anchor location. Check `GET /state`, which returns read positions and the chat, pin, change and member sequences, then load `GET /pins?limit=50` when the pin sequence moved and `GET /messages/changes?afterSeq={seq}&limit=100` when the change sequence moved. Update the presence watch with loaded chat members. Watch the online count for a selected group of up to 200 members and stop it when leaving for a direct chat or larger group. Repeat the state check at most once a minute and on `reads_changed`. Clear a marked-unread chat with `DELETE /unread-mark` on open. |
| Scroll or jump | Older history uses `GET /messages?beforeSeq={first}&limit=50`. The quote jump reveals a cached target locally or uses `GET /messages/around?messageId={id}&limit=50`. Restoring a saved position also supplies `anchorSequence`. |
| Send and reply | Send `send` with request ID, chat ID, body and optional `replyToMessageId`. Observe `queued` and await own `message_saved`. For live frames, `applied` acknowledges covered sequences and can carry the room cursor, while `received_message` releases a notification pending history coverage. A latest-page baseline can send `dismissed`. Uncertain sends use `POST /sends/status`. |
| Mark read | After a foreground dwell, `POST /reads` with `throughSequence` from a visible incoming message. Selected peers observing `reads_changed` check `GET /state`. Reader details use `GET /messages/{messageId}/reads?limit=50`. |
| Edit or delete messages | Edit with `PATCH /messages/{messageId}` and `{body,expectedVersion}`. Delete with `POST /deletions` and `{requestId,scope,target:"MESSAGES",messageIds}`. Scope is `SELF` or `EVERYONE`. Use `GET /state` and `POST /messages/resolve` in batches of at most 100 when the member sequence moves, then reload the latest history. |
| Forward | Temporarily open the source chat, then send the message's text with `chatId`, `forwardFromChatId` and `forwardFromMessageId`. Overlapping actions still address their planned chat. Restore the destination after dispatch or a source failure if the forward still owns the temporary selection. Reconnect restores the planned chat. |
| Pin a message | `PUT /pins/{messageId}` with `scope` of `SELF` for direct and `EVERYONE` for group, then `GET /pins?limit=50`. A `pins_changed` hint also refreshes the selected pins. |
| Sidebar preferences | `PUT /pin`, `PUT /mute` with `{durationSeconds:3600}`, and `PUT /unread-mark`. The preference hint refreshes the summary. |
| Lookup and start a direct chat | `GET /users?query={username}`. Draft selection is local. The first `send` uses `recipientId` in place of `chatId`. Refresh the directory and open the saved chat. |
| Create group and manage members | Look up the chosen users, `POST /chats/groups` with `{name,memberIds}`, refresh the directory and open the group. The member dialog uses `GET /chats/{id}` and `GET /members?limit=50` in parallel. Look up the addition, `POST /members` with `{memberIds}`, reload the dialog, then `DELETE /members/{userId}` and reload again. |
| Rare actions | Account and directory actions run one at a time, about a second apart, near the end of a session. |
| Sessions and sign-in | `GET /auth/sessions`, `POST /auth/logout` then close the socket. `POST /auth/login` with the same device ID, then start directory and socket work. |
| Background, reconnect, close | Background stops foreground reads. The driver reports `activity` on background and foreground transitions, treating background as idle immediately. Foreground refresh checks session, directory, selected chat and pending sends. A blip closes the socket, then takes a fresh ticket, restores the selected subscription and resets the presence watch. Catch-up uses `GET /messages?afterSeq={baseline}&limit=50`, or latest history when detached, then refreshes feature state and pending sends. Close the socket at app close. |

The timed actions approximate browser viewports and human dwell. The sidebar has 14 visible rows, and the history window retains at most 150 messages. The fixture gives the latest seeded message a reply to an early row, so a quote jump can reach beyond the first page. A forward chooses the latest visible seeded message below the fixture sequence boundary. Anchor restoration fetches the initial around page. A first subscription can receive `recovery_failed` if there is no Redis cursor or no retained history. The driver uses SQL catch-up in that case.

Summary repairs back off on temporary failures. A full queue falls back to the directory, and the driver leaves omitted rows alone. The report counts stale items, batches, requested and repaired rows, retries, overflow refreshes and quiet estimate reads. Member dialogs and roster hydration retain the detail endpoint. Selected read propagation still checks chat state.

The presence watch combines loaded direct peers with the selected chat's member preview and caps the set at 500 users. Group directory rows need a detail request for the preview. The driver batches changes into `add` and `remove` and sends watch frames at most once per second per account across its devices. The pacer builds each presence or online-count frame from the current selection and directory when it sends the frame, so a change made while the frame waits is never sent stale. A `RATE_LIMITED` or `DEPENDENCY_UNAVAILABLE` error without a request ID schedules a retry after a delay that starts at three seconds and doubles up to 48 seconds, with up to one second of per-account jitter. When the error names `watch_presence`, only the presence watch is reset to the latest desired users. When it names `watch_online_count`, only the online-count watch is restored to the selected group or stopped. Each named watch keeps its own delay and pauses only its own changes while it waits, and when the delay ends the driver queues only that watch. Further errors for that watch join the queued retry until the pacer sends it. If the pacer cannot start because the background task limit is full, or the retry's write fails locally, for example on a full write buffer, the retry is scheduled again on the same socket after the same delay. These local failures neither extend the backoff nor count as retries. An error without `command`, which comes from a gateway that predates the field, schedules the previous full reset of both watches. Errors naming other commands do not touch presence. A delay returns to three seconds on a new socket or after a minute without failures of that kind, and a retry scheduled on a replaced or closed socket never fires on its successor. The triggering errors still fail the run.

A socket's first nonempty watch and each resync can sample up to three users the socket has never watched. Presence frames carry no watch identifier, so a resync of previously watched users alone counts as `presence.snapshotUnverifiable`. A target that stays watched and eligible without a status for five foreground seconds fails the run. Hidden time pauses the deadline. The report counts explicit unavailability and interruptions from removal, reset or socket close separately. A response for an earlier watch on the same socket counts as stale when the ID is no longer watched. Malformed frames and IDs never watched on that socket still fail the run. Reports count validated frames, observed changes to a watched user's online flag, full resyncs, single-watch retries written to the socket as `presence.watchRetries` and `presence.onlineCountRetries`, and watch commands by type. An error naming a command outside the contract fails decoding as `frameErrorCommand`. They also count `RATE_LIMITED` errors with and without a request ID. Errors without a request ID can come from presence or other socket commands.

The driver retains one history entry per distinct user and online-count chat it asked to watch on the socket. In a benchmark fixture, user history is bounded by the plan's 10,000-account limit. Count history grows only with distinct count watches offered on that connection. Both histories are discarded when the socket closes.

Use the two-account probe to measure a quiet 60-second watch and three clean closes. Both fresh accounts stay connected and active through the quiet window. The reported latency starts when the subject initiates a normal WebSocket close and ends when the watcher receives the offline status.

```sh
node tests/realistic-load/presence-probe.mjs "$api" "$ws" "$origin" current
```

Use `legacy` as the final argument on a polling build. The probe leaves its two accounts and group in the benchmark database.

The profiles cover the flows in the table. Deep links, password changes, session revocation, unpinning, pin reorder, unmute, full history clearing, chat deletion, and notification permissions are outside this workload.

## Limits and evidence

During app open or reconnect, the driver retries a local HTTP capacity refusal once per app-open session check or socket ticket request. It waits 500–999 ms with a stable offset per device, and a retried ticket takes another admission slot. `http.capacityRetries.session` and `http.capacityRetries.ticket` count retries scheduled by the driver. Exhausted retries still fail the action.

The default pacing is one register/login per second and four tickets per second per process. The API proxy defaults to 1 auth request/s with burst 10, and 5 tickets/s with burst 20. The login throttle keys attempts by username and IP, grants five free attempts and clears the record on successful login. The driver uses valid credentials and avoids retries on login and register. Set `--auth-rate` and `--ticket-rate` to stay within the rates actually configured on the stack.

For a dedicated load stack, the relevant environment settings are `MESSENGER_TICKET_IP_RATE`, `MESSENGER_TICKET_IP_BURST`, `MESSENGER_AUTH_IP_RATE`, `MESSENGER_AUTH_IP_BURST`, `MESSENGER_CONNECTION_LIMIT`, `MESSENGER_WS_UPGRADE_RATE`, and `MESSENGER_WS_UPGRADE_BURST`. The default connection limit is 200 per IP and the upgrade limit is 30/s with burst 100. Size connection capacity for peak concurrent devices across generators. On the benchmark stack, edit its external `bench.env` only if needed and recreate only the proxy whose environment changed.

The planner caps the workload at 10,000 accounts, 1,000,000 actions, 200,000 sends, 1,000 planned sends per second and one hour. Per 1,000 users, the runner limits concurrent actions to 512, HTTP operations and background work to 256 each, ticket waiters to 64, and auth waiters to 32. Frames and pending socket output are capped at 64 KiB, HTTP responses at 1 MiB. A failed action remains visible in the report. Scheduling lag compares the planned time against the start of the action handler. Earlier outstanding requests do not block unrelated actions. Data-dependent actions can wait for their specific send or page. Sends also record wire scheduling lag, which includes this wait. A lag above the profile's bound fails the run.

The report includes histogram counts, means, percentile bounds and maxima, plus HTTP statuses, action totals by persona and peak RSS. App-open latency ends at directory readiness, and chat-open latency ends at the first history page usable by the view. Recipient samples cover online direct devices and selected group devices. Delivery via catch-up gets its own bucket. Repeated notifications for the same message are counted separately from conflicting terminal results. Read propagation samples require a selected observer and a refreshed read frontier. Final HTTP resolve checks compare each saved message ID, body and sequence and check every mutation from the actor and one peer. This check measures durable visibility after the run. It doesn't verify physical purge completion or every offline device's local cache.

Server-free checks:

```sh
node --test tests/realistic-load/*.test.mjs
for file in tests/realistic-load/*.mjs; do node --check "$file"; done
```

## Verification and comparison limits

Read writes serialize per account and chat, and share the confirmed account frontier across that actor's devices. A known no-op does not create a propagation expectation, and a serialized write updates that frontier before the next write starts. Failed writes are reported as failures and do not count as confirmed advances. A response above the requested frontier is a no-op. Chat opens, foreground returns and reconnects fetch state with the cached sequence floors. Read hints and recovery failures fetch primary state. Periodic checks retain the one-minute gate. Propagation samples use selected same-account devices and the other participant in a direct chat. Other group members are excluded because the aggregate read maximum cannot identify which member read it.

Forwards select seeded history that workload mutations do not edit. This gives the body comparison an independent, stable expected value. A failed mutation response remains uncertain. Verification resolves deletion operation IDs and accepts an uncertain edit only in its original or requested version with the matching body. The failed workload action remains a failure even when its durable effect is reconciled.

After all offered actions drain, sockets close and pending sends get up to three status passes, in batches of at most 100. Verification then copies the terminal records so its counters share one cutoff. Verification tries healthy sessions for the same account before creating a replacement session. Failed refreshes can be retried by later batches. Parallel action work drains even when a sibling request fails. History catch-up shares in-flight requests per device and chat. Snapshot installation keeps later live rows within the 150-row cache limit and tracks the selection that initialized each chat's change cursor. A skipped snapshot gets up to three attempts when catch-up still needs coverage. Recovery handed to a newer window preserves its rows and checks incremental pages against their SQL snapshot and visibility sequences. It shares one 20-page budget across the handoff; stale pages retry at most three times. A remaining gap at the limit reports `catchUpGap` instead of replacing that window. Treat this as a driver recovery limit when interpreting load failures. If a failed reopen leaves a protected window without a change cursor, recovery reports `catchUpCursorMissing` and releases the worker instead of retrying without progress. A later state check can repair the cursor in a new recovery. The traffic cutoff freezes receipt accounting, workload metrics and sampling before socket shutdown. Final confirmations, HTTP work and failures use verification metrics. Reports use format v2, and merges reject older shards. The pass criteria include missing read propagation and unverified durable checks.

Reports retain up to 20 diagnostic samples per failure kind per worker. Samples contain IDs, sequences, versions, fixed error codes and SHA-256 body hashes. They contain no cookies, passwords or message text. Failed shard merges preserve the source reports. Connections and login/logout operations retain ownership through shutdown. The `ws` transport terminates an unacknowledged close after two seconds and waits for closure.

The driver revision affects request mix, WebSocket behavior and correctness accounting. Use the same driver revision, sidebar mode and diagnostics for both candidates in a backend comparison. A batched run measures a different HTTP mix from a historical run even when both replay the same plan. Compare repeated, interleaved runs under equivalent host conditions. Record runtime and image identities, CPU, memory pressure, swap activity and storage latency.
