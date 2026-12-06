# Sidebar through latest subscriptions and bounded summaries

Status: accepted.

Forwarding every group message hint to every sidebar watcher scales with traffic rather than with what the viewer can see, and a membership removal on a separate channel could let a removed member receive a later preview. Publish compact group values and revocations in room order on a companion channel instead. A latest subscription conflates busy channels while delivering promptly after quiet periods. This bounds fanout by the delivery window at the cost of skipping intermediate values. Controls bypass conflation, and a feed gap pauses delivery until the gateway reauthorizes. Authorizing after feed subscription and tail sampling closes the gap between a membership check and the first observed control. [Latest subscription tests](../../ws/internal/latest/engine_test.go)

Bound summary reads to a recent window so sidebar work stays independent of history length without adding writes per group member. An empty preview may hide older history, and a capped unread count is a lower bound, even at zero. A skip can also make an unread badge approximate because some skipped messages may be the viewer's own. [Summary tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/chat/service/ChatServiceTests.kt)

Edits and deletions can invalidate a preview without a new message. A stale marker or feed gap triggers batched summary repair, with one request in flight. A shared preview cannot encode personal visibility, so the client fences obsolete previews and pending summary responses after a personal history change. [Client reconciliation tests](../../client/src/app/useMessenger.test.tsx)

Order unpinned chats by activity, with pinned chats kept ahead so pin order does not complicate activity pagination. Live pagination can miss a chat that moves ahead of the cursor, so refresh reconciles the directory. An account's own read changes invalidate its badges across devices without joining group streams.

A publication before the feed becomes ready can be missed until the next publication or refresh. Opening a chat uses its full stream and authoritative history because a latest value cannot establish recovery coverage.
