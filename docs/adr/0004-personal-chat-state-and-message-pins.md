# Personal chat state, message pins and forwards

Status: accepted.

Keep chat preferences on membership so accounts that never pin, mute or mark unread need no separate rows. Evaluate mute expiry on reads to avoid a cleanup job. Keep pinned chats ahead of the activity directory so changes to pin order do not complicate activity pagination.

Tie message pins to their message's lifetime and viewer visibility. Shared pins and personal pins use separate sequence scopes so private changes cannot expose activity to other members. [Chat sequence tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/chat/service/ChatSequenceTests.kt)

Forward through the normal send transaction so retries keep their existing guarantees and the sender's access is checked when the copy is saved. The saved copy has its own lifetime. [Forward tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/message/service/MessageForwardTests.kt)
