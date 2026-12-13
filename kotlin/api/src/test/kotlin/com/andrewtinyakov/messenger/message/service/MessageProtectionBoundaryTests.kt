package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SEND_REQUESTS
import com.andrewtinyakov.messenger.message.model.CommandResult
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.crypto.ProtectedBody
import com.andrewtinyakov.messenger.shared.id.newId
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.mockito.Mockito
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.test.context.bean.override.convention.TestBean
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.time.Duration

class MessageProtectionBoundaryTests
    @Autowired
    constructor(
        private val sends: MessageSendService,
        private val batches: MessageSendBatchService,
        private val history: MessageHistoryService,
        private val mutations: MessageMutationService,
        private val chats: ChatService,
    ) : MessengerIntegrationTest() {
        @TestBean(methodName = "recordingProtection")
        private lateinit var protection: MessageProtection

        private val calls = mutableListOf<ProtectionCall>()

        @BeforeEach
        fun recordTransactionBoundaries() {
            calls.clear()
            Mockito.doAnswer {
                calls += ProtectionCall("seal", it.getArgument(0), TransactionSynchronizationManager.isActualTransactionActive())
                it.callRealMethod()
            }.`when`(protection).seal(Mockito.anyString(), Mockito.anyString(), Mockito.anyLong(), Mockito.anyString())
            Mockito.doAnswer {
                calls +=
                    ProtectionCall(
                        "open",
                        it.getArgument<ProtectedBody>(0).chatId,
                        TransactionSynchronizationManager.isActualTransactionActive(),
                    )
                it.callRealMethod()
            }.`when`(protection).open(anyBody())
            Mockito.doAnswer {
                calls += ProtectionCall("fingerprint", it.getArgument(0), TransactionSynchronizationManager.isActualTransactionActive())
                it.callRealMethod()
            }.`when`(protection).fingerprint(Mockito.anyString(), Mockito.any())
        }

        @Test
        fun `ordinary single and batched sends seal outside the transaction for the persisted identity`() {
            val owner = user("boundary-owner")
            val member = user("boundary-member")
            val chat = group(owner, member)
            calls.clear()

            val single = command(owner, newId(), "single body", chat = chat)
            assertEquals(CommandResult.SAVED, sends.process(single))
            val batch = listOf(
                command(owner, newId(), "batched one", chat = chat),
                command(owner, newId(), "batched two", chat = chat),
            )
            assertEquals(listOf(CommandResult.SAVED, CommandResult.SAVED), batches.process(batch))

            assertEquals(
                3,
                calls.count {
                    it.kind == "seal"
                },
            )
            assertEquals(
                3,
                calls.count {
                    it.kind == "fingerprint"
                },
            )
            assertTrue(
                calls.none {
                    it.inTransaction
                },
                calls.toString(),
            )

            val rows = db.selectFrom(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).orderBy(MESSAGES.SEQUENCE).fetch()
            assertEquals(
                listOf("single body", "batched one", "batched two"),
                rows.map {
                    protection.decrypt(it.chatId!!, it.id!!, it.messageVersion!!, it.body!!)
                },
            )
            rows.forEach {
                assertNotEquals(it.body, protection.decrypt(it.chatId!!, it.id!!, it.messageVersion!!, it.body!!))
            }
            val results = db.selectFrom(SEND_REQUESTS).where(SEND_REQUESTS.CHAT_ID.eq(chat)).fetch()
            assertEquals(
                rows.map {
                    it.id
                }.toSet(),
                results.map {
                    it.messageId
                }.toSet(),
            )
            assertTrue(
                results.all {
                    it.fingerprint!!.startsWith("2.")
                },
            )

            calls.clear()
            assertEquals(CommandResult.DUPLICATE, sends.process(single))
            assertEquals(
                listOf(CommandResult.DUPLICATE, CommandResult.CONFLICT),
                batches.process(listOf(batch[0], batch[1].copy(body = "changed"))),
            )
            assertTrue(
                calls.none {
                    it.kind == "seal" && it.inTransaction
                },
                calls.toString(),
            )
            assertEquals(3, db.fetchCount(MESSAGES, MESSAGES.CHAT_ID.eq(chat)))
        }

        @Test
        fun `retries recorded under an older key stay duplicates without a new message`() {
            val owner = user("boundary-rotation-owner")
            val member = user("boundary-rotation-member")
            val chat = group(owner, member)
            val first = command(owner, newId(), "before rotation", chat = chat)
            assertEquals(CommandResult.SAVED, sends.process(first))
            val stored = db.select(SEND_REQUESTS.FINGERPRINT).from(SEND_REQUESTS)
                .where(SEND_REQUESTS.SENDER_ID.eq(owner), SEND_REQUESTS.REQUEST_ID.eq(first.requestId)).fetchSingle().value1()!!
            val digest = digestOf(stored)
            db.update(SEND_REQUESTS).set(SEND_REQUESTS.FINGERPRINT, OLDER.fingerprint(digest))
                .where(SEND_REQUESTS.SENDER_ID.eq(owner), SEND_REQUESTS.REQUEST_ID.eq(first.requestId)).execute()

            assertEquals(CommandResult.DUPLICATE, sends.process(first))
            assertEquals(CommandResult.CONFLICT, sends.process(first.copy(body = "different body")))
            assertEquals(1, db.fetchCount(MESSAGES, MESSAGES.CHAT_ID.eq(chat)))
        }

        @Test
        fun `new direct chats and forwards seal inside the transaction that resolves their chat or source`() {
            val sender = user("boundary-direct-sender")
            val recipient = user("boundary-direct-recipient")
            calls.clear()
            assertEquals(CommandResult.SAVED, sends.process(command(sender, newId(), "first direct", recipient = recipient)))
            assertEquals(
                listOf(true),
                calls.filter {
                    it.kind == "seal"
                }
                    .map {
                        it.inTransaction
                    },
            )

            val source = group(sender, recipient)
            val target = group(recipient, sender)
            assertEquals(CommandResult.SAVED, sends.process(command(sender, newId(), "forwarded body", chat = source)))
            val original = history.messages(ChatId(source), UserId(sender), null, null, 10).messages.single()
            calls.clear()
            val forward = command(recipient, newId(), "client copy", chat = target)
                .copy(forwardFromChatId = source, forwardFromMessageId = original.id)
            assertEquals(CommandResult.SAVED, sends.process(forward))
            assertEquals(
                listOf(target to true),
                calls.filter {
                    it.kind == "seal"
                }
                    .map {
                        it.subject to it.inTransaction
                    },
            )
            assertEquals("forwarded body", history.messages(ChatId(target), UserId(sender), null, null, 10).messages.single().body)
        }

        @Test
        fun `edits seal before and history decrypts after the database work`() {
            val owner = user("boundary-edit-owner")
            val member = user("boundary-edit-member")
            val chat = group(owner, member)
            assertEquals(CommandResult.SAVED, sends.process(command(owner, newId(), "original", chat = chat)))
            val message = history.messages(ChatId(chat), UserId(owner), null, null, 10).messages.single()
            calls.clear()

            val edited = mutations.edit(ChatId(chat), UserId(owner), MessageId(message.id), "edited", 1L)
            assertEquals("edited", edited.body)
            assertEquals("2", edited.messageVersion)
            val around = history.around(ChatId(chat), UserId(member), MessageId(message.id), null, 10)
            assertEquals(
                listOf("edited"),
                around.messages.map {
                    it.body
                },
            )
            val resolved = history.resolve(ChatId(chat), UserId(member), listOf(MessageId(message.id)))
            assertEquals(
                listOf("edited"),
                resolved.messages.map {
                    it.body
                },
            )
            assertEquals(
                listOf("edited"),
                history.messages(ChatId(chat), UserId(member), null, null, 10).messages.map {
                    it.body
                },
            )

            assertEquals(
                1,
                calls.count {
                    it.kind == "seal"
                },
            )
            assertTrue(
                calls.count {
                    it.kind == "open"
                } >= 4,
            )
            assertFalse(
                calls.any {
                    it.inTransaction
                },
                calls.toString(),
            )
            val row = db.selectFrom(MESSAGES).where(MESSAGES.ID.eq(message.id)).fetchSingle()
            assertEquals("edited", protection.decrypt(chat, message.id, 2L, row.body!!))
        }

        private fun group(
            owner: String,
            member: String,
        ): String = chats.createGroup(UserId(owner), "Boundary ${newId()}", listOf(UserId(member))).id

        private fun digestOf(
            stored: String,
        ): String = calls.toList()
            .first {
                it.kind == "fingerprint" && protection.fingerprint(it.subject) == stored
            }.subject

        private fun anyBody(): ProtectedBody = Mockito.any(ProtectedBody::class.java) ?: ProtectedBody.fromStorage("", "", 1, "")

        companion object {
            private val ROOT = ByteArray(32) {
                3
            }
            private val NEWER_ROOT = ByteArray(32) {
                5
            }
            private val TRANSPORT = ByteArray(32) {
                7
            }
            private val OLDER = MessageProtection(mapOf(1 to ROOT), TRANSPORT, 16, Duration.ofMinutes(1))

            @JvmStatic
            fun recordingProtection(): MessageProtection =
                Mockito.spy(MessageProtection(mapOf(1 to ROOT, 2 to NEWER_ROOT), TRANSPORT, 16, Duration.ofMinutes(1)))
        }
    }
