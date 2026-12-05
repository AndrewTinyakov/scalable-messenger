# Viewport sidebar hints and bounded summaries

Status: accepted. Partly superseded by ADR 0006 and ADR 0007.

Bound summary reads to a recent window so sidebar work stays independent of history length without adding writes per group member. The trade-off is that an empty preview may hide older history and a capped unread count is a lower bound, even at zero. [Summary tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/chat/service/ChatServiceTests.kt)

Order unpinned chats by activity. Live pagination can miss a chat that moves ahead of the cursor, so refresh reconciles the directory. An account's own read changes invalidate its badges across devices without requiring those devices to join group streams.

[Latest subscriptions](0006-latest-subscriptions.md) supersede the original sidebar watch and activity channel. [Gateway-owned presence](0007-gateway-owned-presence.md) supersedes the presence design.
