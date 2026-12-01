# Application state machines

This audit covers production client and server code at the PR #6 base, `73abbf4`. Lifecycle modes are named where callers previously had to infer them from combinations of flags, nullable resources, timestamps or strings. Wire schemas, database rows and broker guarantees retain their existing formats.

## Go gateway

### Explicit lifecycle changes

| Owner | Previous representation | Explicit states and transitions |
| --- | --- | --- |
| Socket server | `closing` and `draining` booleans | Accepting → draining → closing, or accepting → closing. Drain never moves a closing server back to draining. Admission and readiness require accepting. |
| Connection, ACK tracker | Separate `closed` booleans | Active → closed. Existing mutexes and `sync.Once` retain their ownership and synchronization duties. |
| Latest subscription | Introduced with ADR 0006 | Pending → active ↔ paused; any state → removed (revoked or closed). A revocation while pending cancels the subscription; paused resumes only after authorization. The engine is open → closed, and a channel feed is connecting ↔ ready. |
| Per-connection command lanes | `commandRunning` and `commandScheduled` booleans | Each lane: idle → queued in the head command's pool → running → queued or idle. Close moves queued to idle and removes the socket's ready entry; a running command keeps its socket and gateway charge until its handler returns. |
| Command worker pool | Introduced with the send, subscription and presence pools | Open → closed when the server context ends. Workers wait on the pool's ready list and exit when it closes. |
| Connection activity | Applied on the reader | Applied → pending on a report → applied at the next activity tick. Each socket keeps one latest report. |
| Group authorization grant | `authorized` and `missed` booleans | Authorizing, authorizing with missed frames, authorized, authorized with missed frames. Authorization retains the missed-frame fact for SQL recovery notification. |
| HTTP upgrade reservation | `reserved` boolean | Unreserved → reserved → released. Activation and deferred cleanup each release at their existing ownership boundary. |
| Handshake connection admission | `handshakeAdmissionState` | Unowned → owned → transferred, or owned → unowned during failed-handshake cleanup. |
| ACK deadline timer | Nil timer and zero armed deadline | Unused → armed → stopped, with stopped → armed and armed deadline replacement. Timer resource allocation is independent of armed/stopped status. |
| Ping cadence | `pingSteady` boolean | Jittered first tick → steady interval. |
| Room registry and local room | `closed` and `retired` booleans | Registry open → closed; local room active → retired. |
| Room membership | Independent atomic `catching` and `left` booleans | Catching up ↔ live; either → left. Compare-and-swap transitions prevent a finishing replay or a renewed catch-up barrier from restoring a departed member. |
| Redis subscription hub | `closed` boolean | Open → closed. |
| Redis shared subscription group | `started` and `closed` booleans | Idle → reading → closed, or idle → closed on failure. |
| Redis listener | `readyClosed` boolean and terminal error nil sentinel | Subscribing → ready → stopped, or subscribing → stopped. Ready and terminal errors retain their separate result payloads. |
| Rabbit publisher | `closed` boolean | Open → closed. |
| Rabbit publishing worker | Nil channel slot | Disconnected → connected → disconnected. Channel resources and transport cancellation follow the same acquisition/release points. |
| Rabbit outstanding publish | Nil `rejected` error | Pending confirmation → returned. The rejection error is the result payload; broker confirmation still resolves or overrides it exactly as before. |
| Handshake instrumentation | `finished` boolean and empty stage string | Active stage → completed stage → active next stage; either → finished setup. Stage labels remain unchanged. |

### Already explicit or intentionally retained

- Rabbit publish requests already have queued, publishing and cancelled states with atomic compare-and-swap transitions.
- Protocol event kinds, command kinds, error codes, handshake stages and monitoring outcome types already name their variants. Generated contract files were not edited.
- Subscribe/reconnect retries and the socket reader/writer loops already express control flow in ordered operations, loops and `select` statements. Retry counts and backoff durations are measurements, not hidden state combinations.
- Context cancellation, channel closure, wait groups and `sync.Once` already express cancellation, notification, joining and one-time cleanup. They remain synchronization mechanisms alongside explicit state values.
- Subscription maps and pointer identity identify current memberships and grant generations. Latest subscriptions match authorization results to the request that owns them and to the channel's feed generation; presence uses per-user versions and per-bucket sequences. These retain their existing identity and time checks; an enum would not replace those facts.
- ACK pending entries, applied/dismissed baselines, message sequence heaps, room epochs and Redis Stream IDs are ordered recovery data. They are not mutually exclusive lifecycle modes.
- Redis connection counts and presence state are written by their owning gateway as absolute values; a dead gateway's entries are removed through the gateway registry. See ADR 0005.
- Nil optional dependencies and resource pointers, boolean authorization/result values, immutable Redis-client ownership, set membership, and wire flags describe capabilities, results or data rather than evolving lifecycle modes.

### Gateway ordering and lock ownership

Each handshake reserves node capacity before the HTTP upgrade so simultaneous upgrades count toward the limit. It joins the user room before validating the session against the API. A racing logout can then be observed as a room event or rejected by session validation. The connection mutex guards its presence state, and the randomized first ping spreads new connections across one interval before the ticker returns to its regular cadence.

A session revocation can arrive from the handshake check, the user-room feed or a periodic session check. When the gateway sees one, it ends the connection's authority in a single transition under the connection mutex. The connection becomes closed, cancels its context, drops queued commands, returns their command budget and ends its group grants. The ACK tracker, sidebar and presence watches are released immediately afterwards, and the closed state already stops their delivery. A queued command never starts, and its socket's ready entry is removed. A running command sees its context cancelled and keeps its command charge until its handler returns, and a publisher worker that claims a send rechecks cancellation before publishing it, so a send cancelled before its claim never reaches the broker.

After that transition, one goroutine attempts the 4003 close frame, with a deadline of at most one second, closes the transport, and only then releases the connection's server slot and user admission lease. The feed and the check batch never wait on a slow socket. Drain and the session checker skip a connection that is already closing. An ACK recovery close takes the same transition with 4001, so whichever close wins owns the frame. The close metric keeps the first observed reason, such as a peer close, and otherwise records the winning frame's code.

### Command scheduling

Each socket keeps two command lanes, each a FIFO in arrival order. The ordered lane holds sends, send envelopes, latest watches, subscriptions and unsubscriptions: sends go to the send pool and the rest to the subscription pool. Only the lane's head command is dispatched, so an earlier send still delays a later subscription or unsubscription on the same socket, a subscribe or unsubscribe stays a barrier between the sends around it, and no ordered command overtakes an earlier one. The presence lane holds presence and online-count watches, which go to the presence pool. It keeps its own arrival order, so presence deltas apply one at a time in the order sent, but it neither waits for nor delays the ordered lane. A slow or queued watch therefore never holds back a later send, and a send never holds back a watch. The client cannot rely on a watch observing a send's effect, because a queued send is not yet saved. Acknowledgements and activity reports bypass both lanes. A socket holds at most one ready entry per lane, in the pool of that lane's head command. After a command finishes, a socket with more commands in its lane rejoins the tail of the next head's pool, so each socket gets one command per turn in each lane. Scheduling only appends to a list and signals a worker; it never blocks the reader or a worker. Close removes both ready entries, so churn cannot leave stale entries behind.

Two histograms split the time before a worker picks up a command, by command kind and outcome. `messenger_ws_command_predecessor_wait_seconds` covers waiting behind earlier commands in the socket's lane, and `messenger_ws_command_ready_wait_seconds` covers waiting on the pool's ready list once the command is its lane's head. The outcome is `started`, `expired` when the deadline passed before pickup, or `closed` when the socket closed first. A command dropped before it became head records only its predecessor wait.

Admission charges the command's class at the socket and at the gateway. Sends get half of `WS_CONNECTION_COMMAND_ITEMS`/`_BYTES` and half of `WS_COMMAND_QUEUE_ITEMS`/`_BYTES`. Subscriptions and presence watches share the other half, so a backlog of sends cannot exhaust capacity for watches, or the reverse. A command keeps its enqueue deadline; one that waits past it fails without running. A command refused at admission, expired in the queue or failed while running produces an `error` frame. When the connection offered `messenger-command-errors.v1`, that frame's `command` names the failed frame type. Workers are fixed per pool, including the presence pool, and joined on shutdown. The defaults stay below the previous total of 64 workers, which the November 21 stress runs saw saturate the API's gRPC pools. The 32 send workers stay within `WS_PUBLISH_CONCURRENCY`. The 12 subscription workers stay within the 16 group-authorization slots, because a group subscription that finds no free slot is refused rather than queued, and latest-watch authorization shares those slots.

Acknowledgements and activity reports are handled on the reader. An activity report stores the socket's latest state and marks it pending. A gateway ticker applies each pending socket's latest state every 200 milliseconds, so continuous reports cannot postpone the trailing state and a socket triggers at most one presence update per tick. A presence watch created before that tick starts with the latest reported visibility. Before decoding, the reader charges each application message against the socket's frame and byte rates, which cover inline acknowledgements and activity too. WebSocket ping and pong control frames are handled inside the transport read and are not charged. When either rate is exhausted, the reader pauses until it recovers; it never drops an acknowledgement.

The ACK tracker counts message frames offered to the socket writer, separately from Redis Stream positions. A receipt resolves one live notification. An applied acknowledgement records device application, and a dismissal resolves the skipped interval. Its cursor limit bounds allocations for client-supplied chat IDs.

The Redis subscription hub owns the primary groups and slot cache. A channel uses the primary for the CRC16/XMODEM hash of its room name, modulo 16,384. The hub releases its mutex before entering a group. The group may take the hub mutex while holding its own. The group mutex guards the listeners, their queues and results, pending unsubscriptions and expected acknowledgements. Closing the readiness or completion channel publishes its result. An unsolicited unsubscribe invalidates the slot cache and retires the listener. Unsubscribe failure rebuilds the shared feed, and a reconnect also invalidates cached slot owners. Rejoining a closed group waits for its removal from the hub.

After a room feed reconnects, the gateway compares the position from the new live subscription to the last known position. It replays publications made during the outage or requests a fresh SQL recovery. Adopting the new tail alone would hide that gap.

The room and presence Redis adapters return a nil interface when listener creation fails. A nil concrete listener pointer boxed into an interface would compare unequal to nil.

## Kotlin services

### Explicit lifecycle changes

| Owner | Previous representation | Explicit states and transitions |
| --- | --- | --- |
| `OutboxPublicationWorker` | `running` boolean plus nullable thread | `Stopped -> Running(thread) -> Stopping(thread) -> Stopped`. The worker owns its thread until its run exits. Readiness events cannot start duplicate workers. A stop that times out retains `Stopping` and blocks replacement. Startup failure restores `Stopped`. |
| `GrpcServerLifecycle` | Nullable server, including during shutdown | `Stopped -> Running(server) -> Stopping(server) -> Stopped`. Start and stop serialize. Termination failure keeps the owned server in `Stopping`; `isRunning` reports only `Running`. A later stop retries termination. |
| `DatabaseTransactionListener` | Independent nullable active/completion timestamps and nullable completion phase string | `Beginning -> Active(started) -> Completing(COMMIT or ROLLBACK, started)`, then removal on terminal callback. Begin failure removes the observation directly. A completion phase always carries its matching timestamp. Existing metric names and labels remain intact. |
| `MessageSendMetrics.TransactionWindow` | Nullable lock/callback timestamps plus `observed` boolean | `Executing(optional lock) -> CallbackFinished(optional lock, finished) -> Observed`, with direct `Executing -> Observed` for failed begin or missing callback. Terminal observations discard timing payloads and repeated completion cannot record twice. |

### Already explicit

- `SendResultStatus` is `SAVED` or `REJECTED`. `SendResult` validates message/sequence/rejection payload combinations. `SendLookupStatus` also represents `UNKNOWN` on HTTP reads.
- `SendDecision` separates repeated, rejected, and accepted requests before SQL writes. `SendTarget` separates existing chats and direct pairs.
- `SendTransactionCompletion` maps Spring's committed, rolled back, and unknown completion codes to typed outcomes. Command processing, acknowledgements, outbox batch/publication stages, and mutation kinds also have enums.
- `DeletionState` distinguishes accepted deletion from completed physical purge. The repository derives the state from authoritative purge progress, rather than maintaining another application flag.
- `MuteEnd` separates forever and timed mute commands. `ChatPreferences` checks that a permanent mute has no end time.

### Retained independent facts and persistence transitions

- The query observer's statement timer, fetch timer, and sticky failure flag are independent observations. They can close separately, and batches can execute multiple statements. Combining them into one exclusive lifecycle would change metric behavior.
- `MessageSendService`'s synchronization registration boolean only chooses fallback metric cleanup if transaction registration did not run. It is a local ownership flag, with no independent stored lifecycle. Batch callback timestamps are local duration measurements.
- Session existence and expiry, chat membership, message deletion/version snapshots, and hidden-history intervals are authoritative SQL facts. Repository reads apply authorization and visibility predicates; transactional repository methods perform their durable transitions. They are not mutable Kotlin lifecycle objects.
- Outbox lease ownership, expiry, retries, and completion are guarded SQL claim/complete operations. A claimed `OutboxMessage` is a publication snapshot, not the authoritative lease record. The refactor keeps the claim transaction and publication retry guarantees.
- Purge and visibility-cleanup jobs progress through SQL cursors and job-row removal. `Int?` batch results distinguish no available job from a batch's removed-row count. They do not carry a multi-step local lifecycle.
- Read watermarks, recovery coverage, pin ranks, mute expiry, unread marks, directory pagination flags, and bounded-loop counters remain independent domain values. Binary status snapshots do not acquire enums solely to rename true and false.
- Metric outcome locals already use named enums. JFR's mutable event fields belong to the JFR event API, rather than an application lifecycle.


## Browser client

### Explicit lifecycle changes

| Module | Machine and transitions | Invariant made explicit |
| --- | --- | --- |
| `client/src/shared/api/socketConnection.ts` | Idle/offline -> ticket -> handshake -> connected; failure -> waiting -> ticket; terminal revoked/disposed. | Each state owns its controller, socket, or timer. Superseded ticket/socket callbacks cannot mutate the current attempt. Connecting, revoked, disposed, and retry timers cannot coexist. |
| `client/src/entities/message/historyRequests.ts` | Pending -> overflowed/cancelled/completed. | Only pending requests retain mutation overlays. Cancelled and overflowed requests cannot share flags or retain overlay buffers. |
| `client/src/features/conversation/mutationRecovery.ts` | Unselected -> awaiting snapshot -> ready -> refreshing -> ready; selection replaces the current state. | A refresh requires a selected chat and known revision. The promise and revision belong to that refresh; stale completion cannot overwrite another selection. |
| `client/src/entities/message/sendRequests.ts` | Each send lane holds one conversation's unresolved requests in creation order. A request stores its lane key when created: the chat ID for a group, and the peer for a direct conversation, whether it targets a draft recipient or the chat ID. A chat-ID send whose peer is unknown reuses the lane of the latest stored request to that chat, and a later send that names the peer moves that chat's unresolved chat-ID-lane requests into the peer lane. A stored request without a lane key, written before lane keys existed, is a barrier at its stored position: requests stored before it settle first, and nothing stored after it dispatches until it settles. Its head moves unverified -> dispatched (awaiting answer) -> awaiting result -> checking -> awaiting result/resend/retryable, and leaves the lane when saved or rejected. Pacer idle -> armed -> idle. Reconciliation ready -> polling -> ready/backoff -> polling. | A lane dispatches only after every earlier request has an outcome, and a sending, queued, unknown or retryable head holds its successors. When the connection selected the send envelope capability, the dispatched step is the head plus the consecutive sending requests behind it for the same target, up to eight requests and 24 KB, sent as one envelope; otherwise it is the head alone. Each item then moves through the same states on its own answer, and the lane stays held until the last of them is saved or rejected. After a lost answer or reconnect the unresolved suffix is resent in order under the original request IDs, as an envelope or singly according to the new connection. The lane key is stored locally and never sent; draft frames keep the recipient target. Removing a chat discards the requests addressed to it. When the directory names the removed chat's peer and lists no other direct chat with that peer, it also discards that peer's draft requests. At most four lanes await a gateway answer; queued, `PUBLISH_UNKNOWN` and ten seconds without an answer free the slot but keep the lane held. Ready lanes dispatch round-robin, 75 ms apart. A transient error backs off only the request that received it, and keeps its confirmation bound when publication is uncertain. Reconnect and reload mark heads unverified until a status check, or a failed one, releases them. |
| `client/src/entities/message/model.ts` | Explicit allowed send-state transition table. | Saved and rejected remain terminal. Sending and retryable may transition between each other. The send queue may move queued back to sending for a same-ID resend, or to retryable when confirmation expires. Existing stored and wire values are preserved. |
| `client/src/entities/message/chatRecovery.ts` | Retry scheduled -> retrying, or cancellation. Synchronization refreshing -> invalidated -> refreshing. | Only a scheduled retry owns a timer. Retry attempt count survives timer execution. A synchronization pass verifies a changed history revision only after all retained batches and the latest page have reconciled. If requests are skipped or fenced by newer revisions, synchronization makes up to three passes and leaves any incomplete revision for the next hint. |
| `client/src/features/message-pins/useMessagePins.ts` | Idle -> refreshing -> invalidated -> refreshing -> idle. | Idle cannot retain rerun intent or a running promise. Completion releases only its own refresh, including after a chat switch. |
| `client/src/entities/message/streamLinger.ts` | Lingering -> resumed, expired after two minutes, evicted as the oldest of three, dropped above three messages a second over ten seconds, or forgotten with the socket. | Only a lingering stream owns its timer and arrival window; resuming or forgetting never sends a second unsubscribe. |
| `client/src/app/useMessengerSocket.ts` | Idle -> scheduled -> refreshing -> idle/scheduled; cleanup -> closed. | The scheduled state owns the timer. Closed is terminal and asynchronous refresh completion cannot schedule more work after cleanup. |
| `client/src/app/useChatDirectory.ts` | Absent request -> refreshing -> invalidated -> refreshing -> absent request. | Serial directory refresh and full-refresh escalation remain unchanged from PR6. The operation names its pending rerun explicitly. |
| `client/src/features/conversation/useConversationFeatures.ts` | Read-summary idle -> refreshing -> invalidated -> refreshing/idle. Read-write idle -> sending -> waiting -> sending/idle. | Summary rerun intent requires an active refresh. A read writer cannot both send and own a delay timer; cleanup invalidates the current chat scope. |
| `client/src/app/App.tsx` | Restoring, anonymous, authenticated, failed. | Restore errors are attached to failed restoration. A retained session is explicit during reconnect and failed refresh. Existing request revision checks and sign-out race handling remain intact. |
| `client/src/widgets/chat-panel/useMessageViewport.ts` | Settled -> pending restoration -> anchored/settled; intentional input, reveal, latest, or pagination settles restoration. | Pending saved-location restoration and a restored resize anchor cannot coexist. A pending restoration owns its location; an anchored restoration owns its message ID and pixel offset. |

### Already explicit or intentionally retained

- `SendState`, connection display state, parsed navigation targets, presence values, deletion scopes, pin scopes, chat kind, and notification choices are typed states already. The send transition rules are now an explicit table; their public values are unchanged.
- `HistoryVisibility`, `RecoveryState`, reading locations, latest/resolved/dismissed SQL sequences, mutation/visibility revisions, Redis cursors, and history bounds are independent facts and monotonic progress data. They are not alternative phases of one machine. Their existing feature methods retain the transitions and reconciliation rules.
- Chat selection, direct draft selection, online observation, page visibility, selected-chat membership/removal, and history-reading intent can legitimately vary independently. Combining them into a product state enum would add combinations without eliminating invalid states.
- Navigation promises, focus requests, paging/catch-up maps, per-message mutation sets, and optional subscriptions already encode one owned operation/resource at their existing boundary. Epoch/revision counters remain stale-result fences rather than artificial phases.
- `WatchPacer`, `PresenceStore`, recovery batching, notification throttles, automatic paging cooldowns and debounce timers have a single scheduling owner plus independent queued data. No competing lifecycle flags were found to combine.
- Dialog/form busy/error states, selection menus, reveal flags, drafts, member search, readers/pins paging flags, clipboard feedback, sound settings, and pointer movement flags are ordinary local UI facts or one request's status. They were inspected and left within their existing components. No rendered behavior or styling was changed.
- Generated HTTP and socket vocabulary are protocol sources of truth and were not edited.
