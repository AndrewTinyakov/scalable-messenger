package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SEND_REQUESTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.SendRejectionReason
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.SendResultStatus
import com.andrewtinyakov.messenger.message.model.CommandResult
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired

class MessageSendEnvelopeTests
    @Autowired
    constructor(
        private val batches: MessageSendBatchService,
    ) : MessengerIntegrationTest() {
        @Test
        fun `mixed envelope keeps accepted items contiguous in item order and records every item's own outcome`() {
            val sender = user("envelope-mixed-sender")
            val recipient = user("envelope-mixed-recipient")
            val chat = directChat(sender, recipient)
            val first = command(sender, newId(), "first", chat = chat)
            val blank = command(sender, newId(), "   ", chat = chat)
            val brokenReply = command(sender, newId(), "reply", chat = chat).copy(replyToMessageId = newId())
            val third = command(sender, newId(), "third", chat = chat)
            val repeatedFirst = first.copy()
            val last = command(sender, newId(), "last", chat = chat)

            assertEquals(
                listOf(
                    CommandResult.SAVED,
                    CommandResult.REJECTED,
                    CommandResult.REJECTED,
                    CommandResult.SAVED,
                    CommandResult.DUPLICATE,
                    CommandResult.SAVED,
                ),
                batches.process(listOf(first, blank, brokenReply, third, repeatedFirst, last)),
            )

            assertEquals(
                listOf(1L to "first", 2L to "third", 3L to "last"),
                db.select(MESSAGES.SEQUENCE, MESSAGES.BODY).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat))
                    .orderBy(MESSAGES.SEQUENCE)
                    .fetch {
                        it.value1() to it.value2()
                    },
            )
            assertEquals(4L, db.select(CHATS.NEXT_SEQUENCE).from(CHATS).where(CHATS.ID.eq(chat)).fetchSingle().value1())
            val outcomes = db.select(SEND_REQUESTS.REQUEST_ID, SEND_REQUESTS.STATUS, SEND_REQUESTS.REASON, SEND_REQUESTS.SEQUENCE)
                .from(SEND_REQUESTS).where(SEND_REQUESTS.CHAT_ID.eq(chat)).fetch()
                .associate {
                    it.value1() to Triple(it.value2(), it.value3(), it.value4())
                }
            assertEquals(5, outcomes.size)
            assertEquals(Triple(SendResultStatus.SAVED, null, 1L), outcomes[first.requestId])
            assertEquals(Triple(SendResultStatus.REJECTED, SendRejectionReason.EMPTY_BODY, null), outcomes[blank.requestId])
            assertEquals(Triple(SendResultStatus.REJECTED, SendRejectionReason.INVALID_REPLY_TARGET, null), outcomes[brokenReply.requestId])
            assertEquals(Triple(SendResultStatus.SAVED, null, 2L), outcomes[third.requestId])
            assertEquals(Triple(SendResultStatus.SAVED, null, 3L), outcomes[last.requestId])
        }

        @Test
        fun `redelivering a committed envelope repeats every outcome without new messages or sequences`() {
            val sender = user("envelope-redelivery-sender")
            val recipient = user("envelope-redelivery-recipient")
            val chat = directChat(sender, recipient)
            val envelope = listOf(
                command(sender, newId(), "one", chat = chat),
                command(sender, newId(), " ", chat = chat),
                command(sender, newId(), "three", chat = chat),
            )
            batches.process(envelope)
            val messageIds = db.select(MESSAGES.ID).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE)
                .fetch(MESSAGES.ID)

            assertEquals(
                List(3) {
                    CommandResult.DUPLICATE
                },
                batches.process(envelope),
            )

            assertEquals(
                messageIds,
                db.select(MESSAGES.ID).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE)
                    .fetch(MESSAGES.ID),
            )
            assertEquals(3L, db.select(CHATS.NEXT_SEQUENCE).from(CHATS).where(CHATS.ID.eq(chat)).fetchSingle().value1())
            assertEquals(3, db.fetchCount(SEND_REQUESTS, SEND_REQUESTS.CHAT_ID.eq(chat)))
        }

        @Test
        fun `an envelope resent after only its prefix committed finishes the rest behind it in order`() {
            val sender = user("envelope-prefix-sender")
            val recipient = user("envelope-prefix-recipient")
            val chat = directChat(sender, recipient)
            val envelope = List(4) {
                command(sender, newId(), "item $it", chat = chat)
            }
            batches.process(envelope.take(2))

            assertEquals(
                listOf(CommandResult.DUPLICATE, CommandResult.DUPLICATE, CommandResult.SAVED, CommandResult.SAVED),
                batches.process(envelope),
            )

            assertEquals(
                listOf("item 0", "item 1", "item 2", "item 3"),
                db.select(MESSAGES.BODY).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE)
                    .fetch(MESSAGES.BODY),
            )
            assertEquals(
                listOf(1L, 2L, 3L, 4L),
                db.select(MESSAGES.SEQUENCE).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE)
                    .fetch(MESSAGES.SEQUENCE),
            )
        }

        @Test
        fun `a reused request ID with different content conflicts without disturbing its neighbours`() {
            val sender = user("envelope-conflict-sender")
            val recipient = user("envelope-conflict-recipient")
            val chat = directChat(sender, recipient)
            val original = command(sender, newId(), "original", chat = chat)
            batches.process(listOf(original))

            assertEquals(
                listOf(CommandResult.CONFLICT, CommandResult.SAVED),
                batches.process(listOf(original.copy(body = "changed"), command(sender, newId(), "neighbour", chat = chat))),
            )

            assertEquals(
                listOf("original", "neighbour"),
                db.select(MESSAGES.BODY).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE)
                    .fetch(MESSAGES.BODY),
            )
        }

        @Test
        fun `a sender removed before the envelope commits gets a rejection per item and consumes no sequence`() {
            val sender = user("envelope-removed-sender")
            val recipient = user("envelope-removed-recipient")
            val chat = directChat(sender, recipient)
            db.deleteFrom(CHAT_MEMBERS).where(CHAT_MEMBERS.CHAT_ID.eq(chat), CHAT_MEMBERS.USER_ID.eq(sender)).execute()
            val envelope = List(3) {
                command(sender, newId(), "item $it", chat = chat)
            }

            assertEquals(
                List(3) {
                    CommandResult.REJECTED
                },
                batches.process(envelope),
            )

            assertEquals(0, db.fetchCount(MESSAGES, MESSAGES.CHAT_ID.eq(chat)))
            assertEquals(1L, db.select(CHATS.NEXT_SEQUENCE).from(CHATS).where(CHATS.ID.eq(chat)).fetchSingle().value1())
            envelope.forEach { item ->
                assertEquals(
                    SendRejectionReason.NOT_A_MEMBER,
                    db.select(SEND_REQUESTS.REASON).from(SEND_REQUESTS).where(SEND_REQUESTS.REQUEST_ID.eq(item.requestId))
                        .fetchSingle().value1(),
                )
            }
        }

        @Test
        fun `a direct draft envelope creates the chat once and saves its items in order`() {
            val sender = user("envelope-draft-sender")
            val recipient = user("envelope-draft-recipient")
            val first = command(sender, newId(), "hello", recipient = recipient)
            val blank = command(sender, newId(), "", recipient = recipient)
            val second = command(sender, newId(), "are you there", recipient = recipient)

            assertEquals(
                listOf(CommandResult.SAVED, CommandResult.REJECTED, CommandResult.SAVED),
                batches.process(listOf(first, blank, second)),
            )
            val pair = listOf(sender, recipient).sorted().joinToString(":")
            val chat = db.select(CHATS.ID).from(CHATS).where(CHATS.DIRECT_PAIR_KEY.eq(pair)).fetchSingle().value1()

            assertEquals(1, db.fetchCount(CHATS, CHATS.DIRECT_PAIR_KEY.eq(pair)))
            assertEquals(
                listOf(1L to "hello", 2L to "are you there"),
                db.select(MESSAGES.SEQUENCE, MESSAGES.BODY).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat))
                    .orderBy(MESSAGES.SEQUENCE)
                    .fetch {
                        it.value1() to it.value2()
                    },
            )
            assertEquals(
                List(3) {
                    CommandResult.DUPLICATE
                },
                batches.process(listOf(first, blank, second)),
            )
            assertEquals(1, db.fetchCount(CHATS, CHATS.DIRECT_PAIR_KEY.eq(pair)))

            val next = command(sender, newId(), "after the chat exists", recipient = recipient)
            assertEquals(listOf(CommandResult.SAVED), batches.process(listOf(next)))
            assertEquals(
                3L,
                db.select(
                    MESSAGES.SEQUENCE,
                ).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE.desc()).limit(1).fetchSingle().value1(),
            )
        }

        @Test
        fun `a direct draft envelope with only rejected items creates no chat`() {
            val sender = user("envelope-empty-draft-sender")
            val recipient = user("envelope-empty-draft-recipient")
            val envelope = List(2) {
                command(sender, newId(), " ", recipient = recipient)
            }

            assertEquals(
                List(2) {
                    CommandResult.REJECTED
                },
                batches.process(envelope),
            )

            val pair = listOf(sender, recipient).sorted().joinToString(":")
            assertEquals(0, db.fetchCount(CHATS, CHATS.DIRECT_PAIR_KEY.eq(pair)))
            envelope.forEach { item ->
                assertEquals(
                    SendRejectionReason.EMPTY_BODY,
                    db.select(SEND_REQUESTS.REASON).from(SEND_REQUESTS).where(SEND_REQUESTS.REQUEST_ID.eq(item.requestId))
                        .fetchSingle().value1(),
                )
                assertNull(
                    db.select(
                        SEND_REQUESTS.CHAT_ID,
                    ).from(SEND_REQUESTS).where(SEND_REQUESTS.REQUEST_ID.eq(item.requestId)).fetchSingle().value1(),
                )
            }
        }

        private fun directChat(
            sender: String,
            recipient: String,
        ): String = newId()
            .also { chat ->
                db.insertInto(CHATS, CHATS.ID, CHATS.KIND, CHATS.DIRECT_PAIR_KEY)
                    .values(chat, ChatKind.DIRECT, listOf(sender, recipient).sorted().joinToString(":"))
                    .execute()
                db.insertInto(CHAT_MEMBERS, CHAT_MEMBERS.CHAT_ID, CHAT_MEMBERS.USER_ID)
                    .values(chat, sender)
                    .values(chat, recipient)
                    .execute()
            }
    }
