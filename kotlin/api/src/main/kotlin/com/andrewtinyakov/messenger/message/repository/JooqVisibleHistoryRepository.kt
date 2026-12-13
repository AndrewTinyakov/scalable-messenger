package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.HIDDEN_MESSAGE_RANGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.tables.Messages
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.asReply
import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot
import com.andrewtinyakov.messenger.message.model.visibility.VisibleHistoryRows
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.CHAT_CLEARED
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.FLOOR
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.HIDDEN_CHAT
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MEMBER_CLEARED
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MUTATION_FLOOR
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MUTATION_SEQ
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.SNAPSHOT_SEQUENCE
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.START
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.VISIBILITY_SEQ
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import org.jooq.CommonTableExpression
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.Record5
import org.jooq.Select
import org.jooq.SelectSelectStep
import org.jooq.Table
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository

private const val SPAN_BUDGET = 16

@Repository
class JooqVisibleHistoryRepository(
    private val db: DSLContext,
    private val protection: MessageProtection,
) : VisibleHistoryRepository {
    override fun page(
        chatId: ChatId,
        userId: UserId,
        cursor: Long?,
        ascending: Boolean,
        limit: Int,
    ): VisibleHistoryRows? {
        val snapshot = snapshot(chatId, userId, cursor, ascending)
        val spans = if (ascending) {
            ascendingSpans(chatId, userId)
        } else {
            descendingSpans(chatId, userId)
        }
        val visible = visibleRows(chatId, userId, ascending, limit)
        val reply = MESSAGES.`as`("reply")
        val rows = db.withRecursive(snapshot, spans)
            .select(
                VisibilitySnapshotTable.STATE + listOf(START, spanEnd()) + visible.fields() + reply.fields(),
            )
            .from(VisibilitySnapshotTable.TABLE)
            .leftJoin(visible)
            .on(DSL.trueCondition())
            .leftJoin(reply)
            .on(
                visible.field(MESSAGES.DELETED_AT)!!.isNull,
                reply.ID.eq(visible.field(MESSAGES.REPLY_TO_MESSAGE_ID)),
                reply.CHAT_ID.eq(chatId.value),
                visibleMessage(chatId, userId, reply.SEQUENCE),
            )
            .orderBy(
                if (ascending) {
                    visible.field(MESSAGES.SEQUENCE)!!.asc()
                } else {
                    visible.field(MESSAGES.SEQUENCE)!!.desc()
                },
            )
            .fetch()
        val first = rows.firstOrNull() ?: return null
        return first.toModel(
            rows.filter {
                it.get(visible.field(MESSAGES.ID)) != null
            }
                .map {
                    it.toModel(visible, reply)
                },
        )
    }

    private fun Record.toModel(
        messages: List<Message>,
    ): VisibleHistoryRows = VisibleHistoryRows(
        snapshot = toModel(),
        start = get(START)!!,
        spanEnd = get(SPAN_END),
        messages = messages,
    )

    private fun snapshot(
        chatId: ChatId,
        userId: UserId,
        cursor: Long?,
        ascending: Boolean,
    ): CommonTableExpression<*> = VisibilitySnapshotTable.of(chatId, userId) { snapshotSequence ->
        when {
            ascending -> DSL.least(DSL.`val`(cursor ?: 0L), snapshotSequence)
            cursor == null -> snapshotSequence
            else -> DSL.least(DSL.`val`(cursor - 1), snapshotSequence)
        }
    }

    private fun descendingSpans(
        chatId: ChatId,
        userId: UserId,
    ): CommonTableExpression<*> {
        val first = descendingStep(START, DSL.inline(1))
            .from(VisibilitySnapshotTable.TABLE)
            .leftJoin(precedingRange(chatId, userId, START))
            .on(DSL.trueCondition())
            .where(START.gt(FLOOR))
        val following = descendingStep(SPAN_NEXT, SPAN_STEP.plus(1))
            .from(SPANS_TABLE)
            .crossJoin(VisibilitySnapshotTable.TABLE)
            .leftJoin(precedingRange(chatId, userId, SPAN_NEXT))
            .on(DSL.trueCondition())
            .where(SPAN_STEP.lt(SPAN_BUDGET), SPAN_NEXT.gt(FLOOR))
        return spansTable(first.unionAll(following))
    }

    private fun descendingStep(
        hi: Field<Long>,
        step: Field<Int>,
    ): SelectSelectStep<Record5<Int, Long, Long, Long, Boolean>> {
        val hidden = RANGE_THROUGH.ge(hi)
        val next = DSL.`when`(RANGE_AFTER.isNull, FLOOR)
            .`when`(hidden, DSL.greatest(RANGE_AFTER, FLOOR))
            .otherwise(DSL.greatest(RANGE_THROUGH, FLOOR))
        return DSL.select(step, next, hi, next, DSL.field(RANGE_AFTER.isNull.or(hidden.not())))
    }

    private fun ascendingSpans(
        chatId: ChatId,
        userId: UserId,
    ): CommonTableExpression<*> {
        val position = DSL.greatest(START, FLOOR)
        val first = ascendingStep(position, DSL.inline(1))
            .from(VisibilitySnapshotTable.TABLE)
            .leftJoin(precedingRange(chatId, userId, position.plus(1L)))
            .on(DSL.trueCondition())
            .leftJoin(followingRange(chatId, userId, position))
            .on(DSL.trueCondition())
            .where(position.lt(SNAPSHOT_SEQUENCE))
        val following = ascendingStep(SPAN_NEXT, SPAN_STEP.plus(1))
            .from(SPANS_TABLE)
            .crossJoin(VisibilitySnapshotTable.TABLE)
            .leftJoin(precedingRange(chatId, userId, SPAN_NEXT.plus(1L)))
            .on(DSL.trueCondition())
            .leftJoin(followingRange(chatId, userId, SPAN_NEXT))
            .on(DSL.trueCondition())
            .where(SPAN_STEP.lt(SPAN_BUDGET), SPAN_NEXT.lt(SNAPSHOT_SEQUENCE))
        return spansTable(first.unionAll(following))
    }

    private fun ascendingStep(
        lo: Field<Long>,
        step: Field<Int>,
    ): SelectSelectStep<Record5<Int, Long, Long, Long, Boolean>> {
        val hidden = RANGE_THROUGH.gt(lo)
        val next = DSL.`when`(hidden, DSL.least(RANGE_THROUGH, SNAPSHOT_SEQUENCE))
            .otherwise(DSL.least(DSL.coalesce(NEXT_RANGE_AFTER, SNAPSHOT_SEQUENCE), SNAPSHOT_SEQUENCE))
        return DSL.select(step, lo, next, next, DSL.field(RANGE_THROUGH.isNull.or(hidden.not())))
    }

    private fun precedingRange(
        chatId: ChatId,
        userId: UserId,
        before: Field<Long>,
    ): Table<*> = DSL.lateral(
        DSL.select(
            HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE.`as`(RANGE_AFTER.name),
            HIDDEN_MESSAGE_RANGES.THROUGH_SEQUENCE.`as`(RANGE_THROUGH.name),
        )
            .from(HIDDEN_MESSAGE_RANGES)
            .where(
                HIDDEN_MESSAGE_RANGES.CHAT_ID.eq(chatId.value),
                HIDDEN_MESSAGE_RANGES.USER_ID.eq(userId.value),
                HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE.lt(before),
            )
            .orderBy(HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE.desc())
            .limit(1),
    ).`as`(RANGE)

    private fun followingRange(
        chatId: ChatId,
        userId: UserId,
        from: Field<Long>,
    ): Table<*> = DSL.lateral(
        DSL.select(
            HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE.`as`(NEXT_RANGE_AFTER.name),
        )
            .from(HIDDEN_MESSAGE_RANGES)
            .where(
                HIDDEN_MESSAGE_RANGES.CHAT_ID.eq(chatId.value),
                HIDDEN_MESSAGE_RANGES.USER_ID.eq(userId.value),
                HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE.ge(from),
            )
            .orderBy(HIDDEN_MESSAGE_RANGES.AFTER_SEQUENCE)
            .limit(1),
    ).`as`(NEXT_RANGE)

    private fun spansTable(
        steps: Select<Record5<Int, Long, Long, Long, Boolean>>,
    ): CommonTableExpression<*> =
        DSL.name(SPANS).fields(SPAN_STEP.name, SPAN_LO.name, SPAN_HI.name, SPAN_NEXT.name, SPAN_FETCH.name).`as`(steps)

    private fun spanEnd(): Field<Long> =
        DSL.field(
            DSL.select(SPAN_NEXT).from(SPANS_TABLE).orderBy(SPAN_STEP.desc()).limit(1),
        ).`as`(SPAN_END.name)

    private fun visibleRows(
        chatId: ChatId,
        userId: UserId,
        ascending: Boolean,
        limit: Int,
    ): Table<*> {
        val order = if (ascending) {
            MESSAGES.SEQUENCE.asc()
        } else {
            MESSAGES.SEQUENCE.desc()
        }
        val spanRows = DSL.lateral(
            DSL.select(*MESSAGES.fields())
                .from(MESSAGES)
                .where(
                    SPAN_FETCH.isTrue,
                    MESSAGES.CHAT_ID.eq(chatId.value),
                    MESSAGES.SEQUENCE.gt(SPAN_LO),
                    MESSAGES.SEQUENCE.le(SPAN_HI),
                    visibleMessage(chatId, userId, MESSAGES.SEQUENCE),
                )
                .orderBy(order)
                .limit(limit + 1),
        ).`as`(SPAN_ROWS)
        val sequence = spanRows.field(MESSAGES.SEQUENCE)!!
        return DSL.select(*spanRows.fields())
            .from(SPANS_TABLE)
            .join(spanRows)
            .on(DSL.trueCondition())
            .orderBy(
                if (ascending) {
                    sequence.asc()
                } else {
                    sequence.desc()
                },
            )
            .limit(limit + 1)
            .asTable(VISIBLE)
    }

    private fun Record.toModel(): VisibilitySnapshot = VisibilitySnapshot(
        snapshotSequence = get(SNAPSHOT_SEQUENCE)!!,
        mutationSeq = get(MUTATION_SEQ)!!,
        mutationFloor = get(MUTATION_FLOOR)!!,
        visibilitySeq = get(VISIBILITY_SEQ)!!,
        clearedThroughSequence = get(MEMBER_CLEARED)!!,
        globalClearedThroughSequence = get(CHAT_CLEARED)!!,
        hidden = get(HIDDEN_CHAT) == true,
    )

    private fun Record.toModel(
        visible: Table<*>,
        reply: Messages,
    ): Message {
        val parent = get(reply.ID)
            ?.let {
                toModel(reply as Table<*>).asReply()
            }
        return toModel(visible).copy(reply = parent)
    }

    private fun Record.toModel(
        table: Table<*>,
    ): Message = Message(
        id = MessageId(get(table.field(MESSAGES.ID))!!),
        chatId = ChatId(get(table.field(MESSAGES.CHAT_ID))!!),
        sequence = get(table.field(MESSAGES.SEQUENCE))!!,
        senderId = UserId(get(table.field(MESSAGES.SENDER_ID))!!),
        body = protection.decrypt(
            get(table.field(MESSAGES.CHAT_ID))!!,
            get(table.field(MESSAGES.ID))!!,
            get(table.field(MESSAGES.MESSAGE_VERSION))!!,
            get(table.field(MESSAGES.BODY))!!,
        ),
        createdAt = get(table.field(MESSAGES.CREATED_AT))!!,
        messageVersion = get(table.field(MESSAGES.MESSAGE_VERSION))!!,
        editedAt = get(table.field(MESSAGES.EDITED_AT)),
        deletedAt = get(table.field(MESSAGES.DELETED_AT)),
        replyToMessageId = get(table.field(MESSAGES.REPLY_TO_MESSAGE_ID))?.let(::MessageId),
        forwardedFromUserId = get(table.field(MESSAGES.FORWARDED_FROM_USER_ID))?.let(::UserId),
    )

    private companion object {
        const val SPANS = "spans"
        const val RANGE = "preceding_range"
        const val NEXT_RANGE = "next_range"
        const val SPAN_ROWS = "span_rows"
        const val VISIBLE = "visible"
        val SPANS_TABLE: Table<Record> = DSL.table(DSL.name(SPANS))
        val SPAN_STEP: Field<Int> = DSL.field(DSL.name(SPANS, "span_step"), Int::class.java)
        val SPAN_LO: Field<Long> = DSL.field(DSL.name(SPANS, "span_lo"), Long::class.java)
        val SPAN_HI: Field<Long> = DSL.field(DSL.name(SPANS, "span_hi"), Long::class.java)
        val SPAN_NEXT: Field<Long> = DSL.field(DSL.name(SPANS, "next_position"), Long::class.java)
        val SPAN_FETCH: Field<Boolean> = DSL.field(DSL.name(SPANS, "fetch_rows"), Boolean::class.java)
        val SPAN_END: Field<Long> = DSL.field(DSL.name("span_end"), Long::class.java)
        val RANGE_AFTER: Field<Long> = DSL.field(DSL.name(RANGE, "after_sequence"), Long::class.java)
        val RANGE_THROUGH: Field<Long> = DSL.field(DSL.name(RANGE, "through_sequence"), Long::class.java)
        val NEXT_RANGE_AFTER: Field<Long> = DSL.field(DSL.name(NEXT_RANGE, "after_sequence"), Long::class.java)
    }
}
