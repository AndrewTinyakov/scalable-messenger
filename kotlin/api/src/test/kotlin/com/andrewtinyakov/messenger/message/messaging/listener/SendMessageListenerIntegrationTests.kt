package com.andrewtinyakov.messenger.message.messaging.listener

import com.andrewtinyakov.messenger.generated.messaging.command.SendCommandItemV1
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageBatchCommandV1
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSENGER_OUTBOX_EVENTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SEND_REQUESTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.SendRejectionReason
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.SendResultStatus
import com.andrewtinyakov.messenger.message.model.SendBatch
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import com.rabbitmq.client.Channel
import org.jooq.impl.DSL
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.mockito.Mockito
import org.springframework.amqp.core.Message
import org.springframework.amqp.core.MessageProperties
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.support.TransactionTemplate
import tools.jackson.databind.ObjectMapper
import java.time.OffsetDateTime
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class SendMessageListenerIntegrationTests
    @Autowired
    constructor(
        private val listener: SendMessageListener,
        private val mapper: ObjectMapper,
        private val transactions: TransactionTemplate,
    ) : MessengerIntegrationTest() {
        private val outboxRequestId = DSL.jsonbGetAttributeAsText(MESSENGER_OUTBOX_EVENTS.PAYLOAD, "requestId")
        private val outboxReason = DSL.jsonbGetAttributeAsText(MESSENGER_OUTBOX_EVENTS.PAYLOAD, "reason")
        private val outboxRoom = DSL.jsonbGetAttributeAsText(MESSENGER_OUTBOX_EVENTS.PAYLOAD, "room")

        @Test
        fun `redelivered duplicates of a saved send are acknowledged without waiting for the chat row lock`() {
            val sender = user("listener-duplicate-sender")
            val chat = directChat(sender, user("listener-duplicate-recipient"))
            val original = SendMessageCommandV1.create(
                chatId = chat,
                requestId = newId(),
                senderId = sender,
                body = "once",
                sentAt = sentAt,
            )
            val conflict = original.copy(body = "changed")
            val first = Mockito.mock(Channel::class.java)
            listener.onSendCommand(listOf(single(original, 1L)), first)
            Mockito.verify(first).basicAck(1L, false)

            val locked = CountDownLatch(1)
            val release = CountDownLatch(1)
            val holder = concurrently {
                transactions.execute {
                    db.selectFrom(CHATS).where(CHATS.ID.eq(chat)).forNoKeyUpdate().fetchSingle()
                    locked.countDown()
                    release.await(30, TimeUnit.SECONDS)
                }
            }
            try {
                check(locked.await(10, TimeUnit.SECONDS)) {
                    "Chat row lock was not taken"
                }
                val redelivered = Mockito.mock(Channel::class.java)
                concurrently {
                    listener.onSendCommand(listOf(single(original, 2L), single(conflict, 3L)), redelivered)
                }.get(10, TimeUnit.SECONDS)

                Mockito.verify(redelivered).basicAck(2L, false)
                Mockito.verify(redelivered).basicAck(3L, false)
                Mockito.verifyNoMoreInteractions(redelivered)
            } finally {
                release.countDown()
                holder.get(10, TimeUnit.SECONDS)
            }

            assertEquals(listOf(1L to "once"), savedMessages(chat))
            assertEquals(2L, nextSequence(chat))
            assertEquals(Triple(SendResultStatus.SAVED, null, 1L), outcome(original.requestId))
            assertEquals(
                listOf("REQUEST_ID_CONFLICT" to "user:$sender"),
                db.select(outboxReason, outboxRoom).from(MESSENGER_OUTBOX_EVENTS)
                    .where(outboxRequestId.eq(original.requestId).and(outboxReason.isNotNull))
                    .fetch {
                        it.value1() to it.value2()
                    },
            )
        }

        private val sentAt = OffsetDateTime.parse("2026-09-26T10:00:00Z")

        @Test
        fun `an envelope item with an embedded NUL is rejected while its neighbours commit and redelivery repeats every outcome`() {
            val sender = user("listener-nul-sender")
            val chat = directChat(sender, user("listener-nul-recipient"))
            val items = listOf("before", "broken\u0000body", "after")
                .map {
                    SendCommandItemV1(requestId = newId(), body = it)
                }
            val command = SendMessageBatchCommandV1.create(chatId = chat, senderId = sender, sentAt = sentAt, items = items)
            val channel = Mockito.mock(Channel::class.java)

            listener.onSendCommand(listOf(envelope(command, 7L)), channel)

            Mockito.verify(channel).basicAck(7L, false)
            Mockito.verifyNoMoreInteractions(channel)
            assertEquals(listOf(1L to "before", 2L to "after"), savedMessages(chat))
            assertEquals(3L, nextSequence(chat))
            assertEquals(
                listOf(
                    Triple(SendResultStatus.SAVED, null, 1L),
                    Triple(SendResultStatus.REJECTED, SendRejectionReason.PROCESSING_FAILED, null),
                    Triple(SendResultStatus.SAVED, null, 2L),
                ),
                items.map {
                    outcome(it.requestId)
                },
            )
            assertEquals(listOf("PROCESSING_FAILED"), rejectionEvents(items[1].requestId))

            val redelivered = Mockito.mock(Channel::class.java)
            listener.onSendCommand(listOf(envelope(command, 8L)), redelivered)

            Mockito.verify(redelivered).basicAck(8L, false)
            Mockito.verifyNoMoreInteractions(redelivered)
            assertEquals(listOf(1L to "before", 2L to "after"), savedMessages(chat))
            assertEquals(3L, nextSequence(chat))
            assertEquals(3, db.fetchCount(SEND_REQUESTS, SEND_REQUESTS.CHAT_ID.eq(chat)))
            assertEquals(listOf("PROCESSING_FAILED"), rejectionEvents(items[1].requestId))
        }

        @Test
        fun `single commands polled together keep a NUL command from rolling back its valid peers`() {
            val sender = user("listener-nul-single-sender")
            val chat = directChat(sender, user("listener-nul-single-recipient"))
            val commands = listOf("first", "\u0000", "third")
                .map { body ->
                    SendMessageCommandV1.create(chatId = chat, requestId = newId(), senderId = sender, body = body, sentAt = sentAt)
                }
            val channel = Mockito.mock(Channel::class.java)

            listener.onSendCommand(
                commands.mapIndexed { index, command ->
                    single(command, index + 1L)
                },
                channel,
            )

            (1L..3L).forEach {
                Mockito.verify(channel).basicAck(it, false)
            }
            Mockito.verifyNoMoreInteractions(channel)
            assertEquals(listOf(1L to "first", 2L to "third"), savedMessages(chat))
            assertEquals(Triple(SendResultStatus.REJECTED, SendRejectionReason.PROCESSING_FAILED, null), outcome(commands[1].requestId))
        }

        @Test
        fun `a direct draft envelope whose only items contain NUL creates no chat`() {
            val sender = user("listener-nul-draft-sender")
            val recipient = user("listener-nul-draft-recipient")
            val items = List(2) {
                SendCommandItemV1(requestId = newId(), body = "draft\u0000$it")
            }
            val channel = Mockito.mock(Channel::class.java)

            listener.onSendCommand(
                listOf(
                    envelope(
                        SendMessageBatchCommandV1.create(recipientId = recipient, senderId = sender, sentAt = sentAt, items = items),
                        3L,
                    ),
                ),
                channel,
            )

            Mockito.verify(channel).basicAck(3L, false)
            Mockito.verifyNoMoreInteractions(channel)
            assertEquals(0, db.fetchCount(CHATS, CHATS.DIRECT_PAIR_KEY.eq(listOf(sender, recipient).sorted().joinToString(":"))))
            items.forEach {
                assertEquals(Triple(SendResultStatus.REJECTED, SendRejectionReason.PROCESSING_FAILED, null), outcome(it.requestId))
            }
        }

        private fun envelope(
            command: SendMessageBatchCommandV1,
            tag: Long,
        ) = Message(
            mapper.writeValueAsBytes(command),
            MessageProperties()
                .apply {
                    deliveryTag = tag
                    type = SendBatch.ENVELOPE_TYPE
                },
        )

        private fun single(
            command: SendMessageCommandV1,
            tag: Long,
        ) =
            Message(
                mapper.writeValueAsBytes(command),
                MessageProperties()
                    .apply {
                        deliveryTag = tag
                    },
            )

        private fun savedMessages(
            chat: String,
        ) = db.select(MESSAGES.SEQUENCE, MESSAGES.BODY).from(MESSAGES)
            .where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE)
            .fetch {
                it.value1() to it.value2()
            }

        private fun nextSequence(
            chat: String,
        ) = db.select(CHATS.NEXT_SEQUENCE).from(CHATS).where(CHATS.ID.eq(chat)).fetchSingle().value1()

        private fun outcome(
            requestId: String,
        ) = db.select(SEND_REQUESTS.STATUS, SEND_REQUESTS.REASON, SEND_REQUESTS.SEQUENCE)
            .from(SEND_REQUESTS).where(SEND_REQUESTS.REQUEST_ID.eq(requestId)).fetchSingle()
            .let {
                Triple(it.value1(), it.value2(), it.value3())
            }

        private fun rejectionEvents(
            requestId: String,
        ) = db.select(outboxReason).from(MESSENGER_OUTBOX_EVENTS)
            .where(outboxRequestId.eq(requestId)).fetch(outboxReason)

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
