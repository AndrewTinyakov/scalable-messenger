# Latest subscriptions with ordered revocation

Status: accepted. Supersedes the live-hint parts of [ADR 0003](0003-viewport-sidebar-hints.md): the sidebar watch, its 30-second grants and renewal, the per-frame grant check and the `messenger:{activity:<chatId>}:live` channel. ADR 0003's bounded summaries, unread window and directory ordering still apply.

## Context

The publisher sent one bodyless or preview-bearing `sidebar_activity` per group message on a separate activity channel. Gateways forwarded one frame per message to every watching socket with no rate cap, renewed every grant each 30 seconds and checked the grant under a node-wide mutex before writing each frame. A member's removal travelled on the personal room, unordered with the activity channel, so a preview of a message sent after the removal could still reach the removed account.

## Decision

**Compact companion channel.** The room script publishes the full event on `messenger:{group:X}:live` and an envelope on `messenger:{group:X}:latest` in the same call and Redis slot. Both carry the same epoch, Stream ID and previous Stream ID, and the envelope carries the group publication order. Every group publication that passes the order check yields one envelope: a saved message carries the compact value built from the hydrated message (chat sequence, message ID, sender ID and username, creation time and the 160-character preview); `member_removed` becomes `control: REVOKE` with the removed user IDs; chat deletion becomes `control: CLOSE`; other events only advance the cursor. A message no longer visible at hydration publishes only its chat ID and sequence, and clients refresh that row. Duplicate and out-of-order publications skip both channels.

**Generic gateway latest mode.** The gateway has no sidebar concept. `WS_LATEST_NAMESPACES` lists the namespaces whose `<namespace>:<id>:latest` channels may be watched; `group` is the default. The compact value is opaque to the gateway, which only requires a JSON object of at most 1 KiB and drops and counts larger values. Each node keeps one slot and publication counter per channel. A subscription records the counter it last sent and when. If its window has passed, a publication is delivered at once. Otherwise the subscription waits for the shared ticker: its next flush is the first tick at least one window after the last send whose tick index matches the channel's hash phase, so subscribers of one channel flush together and channels spread across ticks. Each item carries `skipped`, the values the subscription did not see, at least 1 after a feed gap. A socket receives at most one batched `latest` frame per tick, at most 32 KiB; items that do not fit stay pending for the next tick, where the newest value replaces them. Controls bypass conflation.

**Windows and limits.** A subscription has one window: 1000 ms by default and at most 1000 ms, with a server floor from `WS_LATEST_MIN_WINDOW` (250 ms by default). Values below the floor or above the maximum are rejected; others round up to the 50 ms tick (`WS_LATEST_TICK`). A socket holds at most 100 latest subscriptions (`WS_LATEST_PER_CONNECTION`) and a node at most 100,000 (`WS_LATEST_SUBSCRIPTIONS`).

**Subscription states.** `pending` until authorized, `active`, `paused` after a feed loss, a cursor or predecessor gap, an epoch change or the backstop deadline, and `removed` with reason `revoked` or `closed`. A revocation that arrives while a subscription is pending cancels it, as group stream subscriptions already do. A paused subscription delivers nothing until it is authorized again.

**Authorization.** `AuthorizeChannels` replaces `AuthorizeSidebar` and no longer returns direct peers. The API authorizes readable, undeleted, unhidden groups. The gateway authorizes only after the channel's Redis feed is subscribed, so any later revocation reaches it in channel order. Requests batch up to 100 channels, keep one request in flight per socket, share the group-authorization slots and retry dependency failures with backoff. The 30-second renewal sweep and the per-frame grant check are gone. Revocation arrives in order on the compact channel, gaps pause and reauthorize, and a 10-minute backstop deadline equal to the group stream lease reauthorizes long-lived subscriptions.

**Client frames.** `watch {mode: "latest", window, channels}` replaces the connection's set; only newly added channels are authorized. The gateway sends `latest {items: [{channel, data, skipped}]}` and `unsubscribed {channel, reason}`. The client sends the set when the visible groups change and on reconnect, without renewal. When nothing was skipped it applies the preview locally without HTTP. Otherwise it adds `skipped` to the unread count as an estimate, capped at the 256-message window and shown as a lower bound, and fetches the exact row when the chat opens or after the row has been quiet for 5 seconds.

**Open chats.** Stream subscriptions keep their semantics. Opening a chat subscribes, fetches the newest history page over HTTP and then replays live frames above the page's snapshot sequence. A left group stream lingers for up to 2 minutes, at most 3 at a time, and drops early when it averages more than 3 messages a second over 10 seconds. The client upgrades to a stream only when a chat opens, never because of rate.

**Personal state.** A shared preview cannot know a viewer's personal deletions or clears. The client fences previews at or below a cutoff it knows: its own personal deletions and clears, and the chat sequence of personal history changes from its other devices. A fenced preview is never applied; the row is fetched instead.

**Sends** keep the transactional membership check in the send service. The gateway adds no membership check for sends.

## Consequences

Delivery cost per watched group is bounded by the window instead of the message rate, and authorization runs once per new channel, after gaps and every 10 minutes. A removed member receives values published before the removal and nothing after it. A conflated item can report skipped values, so a burst costs one later row fetch instead of one per message. Previews no longer carry an exact unread count when values were skipped; the estimate is labelled as such until the exact count arrives.

A node pauses and reauthorizes all watchers of a channel after an epoch reset, including the reset that follows a quiet group's idle history TTL. Values published while a subscription is paused but before its reauthorization are delivered after the account is confirmed again.

## Rollout

The change landed in four steps in one pull request: the gateway accepted both the sidebar watch and latest subscriptions; the publisher published both channels; the client switched to latest subscriptions; the sidebar watch, activity channel and `AuthorizeSidebar` were removed. Deploy in that order, or deploy the publisher and API before the gateway and the gateway before the client.
