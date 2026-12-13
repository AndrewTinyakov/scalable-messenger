package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.infrastructure.database.EntryPointResolver
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.HIDDEN_MESSAGE_RANGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.pin.PinScope
import com.andrewtinyakov.messenger.message.web.payload.MessageHistoryResponse
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import io.micrometer.core.instrument.MeterRegistry
import org.jooq.impl.DSL
import org.jooq.impl.SQLDataType
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired

class VisibleHistoryTests
    @Autowired
    constructor(
        private val chats: ChatService,
        private val history: MessageHistoryService,
        private val registry: MeterRegistry,
        private val entryPoints: EntryPointResolver,
        private val sends: MessageSendService,
        private val edits: MessageMutationService,
        private val pins: MessagePinService,
    ) : MessengerIntegrationTest() {
        @Test
        fun `paging either way returns exactly the visible messages inside each certified interval`() {
            val owner = user("visible-paging-owner")
            val member = user("visible-paging-member")
            val chat = chats.createGroup(UserId(owner), "Visible paging", listOf(member).map(::UserId)).id
            seed(chat, owner, 300)
            db.update(CHAT_MEMBERS)
                .set(CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE, 5L)
                .where(CHAT_MEMBERS.CHAT_ID.eq(chat), CHAT_MEMBERS.USER_ID.eq(member))
                .execute()
            val ranges = listOf(10L to 12L, 20L to 21L, 40L to 200L, 205L to 206L, 207L to 208L) +
                (220L until 260L step 3).map {
                    it to it + 1
                } +
                listOf(295L to 300L)
            ranges.forEach { (after, through) ->
                db.insertInto(HIDDEN_MESSAGE_RANGES)
                    .set(HIDDEN_MESSAGE_RANGES.CHAT_ID, chat)
                    .set(HIDDEN_MESSAGE_RANGES.USER_ID, member)
                    .set(HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE, after)
                    .set(HIDDEN_MESSAGE_RANGES.THROUGH_SEQUENCE, through)
                    .execute()
            }
            val visible = (6L..300L).filter { sequence ->
                ranges.none { (after, through) ->
                    sequence > after && sequence <= through
                }
            }

            val backward = walk { cursor ->
                history.messages(ChatId(chat), UserId(member), null, cursor, 7)
            }
            val forward = walk { cursor ->
                history.messages(ChatId(chat), UserId(member), cursor ?: 0L, null, 7)
            }

            listOf(backward, forward)
                .forEach { pages ->
                    pages.forEach { page ->
                        val after = page.coverageAfterSequence.toLong()
                        val through = page.coverageThroughSequence.toLong()
                        assertEquals(
                            visible.filter {
                                it in (after + 1)..through
                            },
                            page.messages.map {
                                it.sequence.toLong()
                            },
                        )
                    }
                    assertEquals(
                        visible,
                        pages.flatMap { page ->
                            page.messages.map {
                                it.sequence.toLong()
                            }
                        }
                            .sorted(),
                    )
                }
        }

        @Test
        fun `both directions honor clear cutoffs and cursors inside hidden ranges without exposing reply text`() {
            val owner = user("visible-cutoff-owner")
            val member = user("visible-cutoff-member")
            val chat = chats.createGroup(UserId(owner), "Visible cutoffs", listOf(UserId(member))).id
            seed(chat, owner, 12)
            db.update(CHATS).set(CHATS.CLEARED_THROUGH_SEQUENCE, 2L).where(CHATS.ID.eq(chat)).execute()
            db.update(CHAT_MEMBERS)
                .set(CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE, 3L)
                .where(CHAT_MEMBERS.CHAT_ID.eq(chat), CHAT_MEMBERS.USER_ID.eq(member))
                .execute()
            hide(chat, member, 5L, 8L)
            reply(chat, from = 9L, to = 2L)
            reply(chat, from = 10L, to = 3L)
            reply(chat, from = 11L, to = 7L)
            reply(chat, from = 12L, to = 5L)

            val after = history.messages(ChatId(chat), UserId(member), 6L, null, 10)
            val before = history.messages(ChatId(chat), UserId(member), null, 8L, 10)
            val all = history.messages(ChatId(chat), UserId(member), null, null, 10)

            assertEquals(
                listOf("4", "5"),
                before.messages.map {
                    it.sequence
                },
            )
            assertEquals(
                listOf("9", "10", "11", "12"),
                after.messages.map {
                    it.sequence
                },
            )
            assertEquals(
                listOf(null, null, null, "fixture 5"),
                after.messages.map {
                    it.replyBody
                },
            )
            assertEquals(before.messages + after.messages, all.messages)
        }

        @Test
        fun `a page that fills exactly certifies the hidden ranges behind it`() {
            val owner = user("visible-exact-owner")
            val member = user("visible-exact-member")
            val forward = chats.createGroup(UserId(owner), "Visible exact forward", listOf(member).map(::UserId)).id
            val backward = chats.createGroup(UserId(owner), "Visible exact backward", listOf(member).map(::UserId)).id
            seed(forward, owner, 3)
            seed(backward, owner, 3)
            hide(forward, member, 1L, 3L)
            hide(backward, member, 0L, 2L)

            val after = history.messages(ChatId(forward), UserId(member), 0L, null, 1)
            val before = history.messages(ChatId(backward), UserId(member), null, null, 1)

            assertEquals(
                listOf(listOf("1"), "3", false, "0", "3"),
                listOf(
                    after.messages.map {
                        it.sequence
                    },
                    after.nextSequence,
                    after.hasMore,
                    after.coverageAfterSequence,
                    after.coverageThroughSequence,
                ),
            )
            assertEquals(
                listOf(listOf("3"), "1", false, "0", "3"),
                listOf(
                    before.messages.map {
                        it.sequence
                    },
                    before.nextSequence,
                    before.hasMore,
                    before.coverageAfterSequence,
                    before.coverageThroughSequence,
                ),
            )
        }

        @Test
        fun `a history page with reply previews runs one query without a transaction`() {
            val owner = user("visible-statement-owner")
            val member = user("visible-statement-member")
            val chat = chats.createGroup(UserId(owner), "Visible statement", listOf(member).map(::UserId)).id
            seed(chat, owner, 6)
            db.insertInto(HIDDEN_MESSAGE_RANGES)
                .set(HIDDEN_MESSAGE_RANGES.CHAT_ID, chat)
                .set(HIDDEN_MESSAGE_RANGES.USER_ID, member)
                .set(HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE, 1L)
                .set(HIDDEN_MESSAGE_RANGES.THROUGH_SEQUENCE, 2L)
                .execute()
            reply(chat, from = 5L, to = 1L)
            reply(chat, from = 6L, to = 2L)
            val entryPoint = entryPoints.current()

            fun recorded(
                name: String,
            ): Long = registry.find(name).tags("entrypoint_kind", entryPoint.kind, "entrypoint", entryPoint.name).timers()
                .sumOf {
                    it.count()
                }
            val transactions = recorded("messenger.database.transaction")
            val queries = recorded("messenger.database.query")

            val page = history.messages(ChatId(chat), UserId(member), null, null, 10)

            assertEquals(transactions, recorded("messenger.database.transaction"))
            assertEquals(queries + 1, recorded("messenger.database.query"))
            assertEquals(
                listOf("1", "3", "4", "5", "6"),
                page.messages.map {
                    it.sequence
                },
            )
            val bySequence = page.messages.associateBy {
                it.sequence
            }
            assertEquals("fixture 1", bySequence.getValue("5").replyBody)
            assertNull(bySequence.getValue("6").replyBody)
        }

        @Test
        fun `change and pin pages each run one query without a transaction`() {
            val owner = user("visible-changes-owner")
            val member = user("visible-changes-member")
            val chat = chats.createGroup(UserId(owner), "Visible changes", listOf(member).map(::UserId)).id
            repeat(3) {
                sends.process(command(owner, newId(), "message $it", chat = chat))
            }
            val saved = history.messages(ChatId(chat), UserId(owner), null, null, 10).messages
            edits.edit(ChatId(chat), UserId(owner), MessageId(saved[1].id), "edited", saved[1].messageVersion.toLong())
            pins.pin(ChatId(chat), UserId(owner), MessageId(saved[2].id), PinScope.EVERYONE)
            val entryPoint = entryPoints.current()

            fun recorded(
                name: String,
            ): Long = registry.find(name).tags("entrypoint_kind", entryPoint.kind, "entrypoint", entryPoint.name).timers()
                .sumOf {
                    it.count()
                }
            val transactions = recorded("messenger.database.transaction")
            val queries = recorded("messenger.database.query")

            val changes = history.changes(ChatId(chat), UserId(member), 0L, 10)
            val pinned = pins.list(ChatId(chat), UserId(member), null, 10)

            assertEquals(transactions, recorded("messenger.database.transaction"))
            assertEquals(queries + 2, recorded("messenger.database.query"))
            assertEquals(
                listOf("edited"),
                changes.changes.mapNotNull {
                    it.message?.body
                },
            )
            assertEquals(listOf(saved[2].id), pinned.pinnedMessageIds)
            assertEquals("message 2", pinned.pins.single().message.body)
        }

        private fun hide(
            chat: String,
            member: String,
            after: Long,
            through: Long,
        ) {
            db.insertInto(HIDDEN_MESSAGE_RANGES)
                .set(HIDDEN_MESSAGE_RANGES.CHAT_ID, chat)
                .set(HIDDEN_MESSAGE_RANGES.USER_ID, member)
                .set(HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE, after)
                .set(HIDDEN_MESSAGE_RANGES.THROUGH_SEQUENCE, through)
                .execute()
        }

        private fun walk(
            read: (Long?) -> MessageHistoryResponse,
        ): List<MessageHistoryResponse> {
            val pages = mutableListOf<MessageHistoryResponse>()
            var cursor: Long? = null
            do {
                val page = read(cursor)
                pages += page
                cursor = page.nextSequence.toLong()
                assertTrue(pages.size < 200, "paging did not progress")
            } while (page.hasMore)
            return pages
        }

        private fun reply(
            chat: String,
            from: Long,
            to: Long,
        ) {
            val target = db.select(MESSAGES.ID).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat), MESSAGES.SEQUENCE.eq(to))
            db.update(MESSAGES)
                .set(MESSAGES.REPLY_TO_MESSAGE_ID, target.asField<String>())
                .where(MESSAGES.CHAT_ID.eq(chat), MESSAGES.SEQUENCE.eq(from))
                .execute()
        }

        private fun seed(
            chat: String,
            sender: String,
            count: Int,
        ) {
            val series = DSL.generateSeries(1, count).`as`("series", "i")
            val sequence = series.field(0, SQLDataType.INTEGER)!!
            val id = DSL.concat(DSL.inline(chat.take(20)), DSL.lpad(sequence.cast(SQLDataType.VARCHAR), 6, "0"))
            db.insertInto(
                MESSAGES,
                MESSAGES.ID,
                MESSAGES.CHAT_ID,
                MESSAGES.SEQUENCE,
                MESSAGES.SENDER_ID,
                MESSAGES.BODY,
                MESSAGES.CREATED_AT,
            )
                .select(
                    db.select(
                        id,
                        DSL.inline(chat),
                        sequence.cast(SQLDataType.BIGINT),
                        DSL.inline(sender),
                        DSL.concat(DSL.inline("fixture "), sequence.cast(SQLDataType.VARCHAR)),
                        DSL.currentOffsetDateTime(),
                    ).from(series),
                ).execute()
            db.update(CHATS)
                .set(CHATS.NEXT_SEQUENCE, count.toLong() + 1)
                .set(CHATS.LAST_MESSAGE_SEQUENCE, count.toLong())
                .where(CHATS.ID.eq(chat))
                .execute()
        }
    }
