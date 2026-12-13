package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGE_CHANGES
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.change.MessageChange
import com.andrewtinyakov.messenger.message.model.change.MessageChangeKind
import com.andrewtinyakov.messenger.message.model.change.MessageChangePage
import com.andrewtinyakov.messenger.message.model.change.cutChangePage
import com.andrewtinyakov.messenger.shared.crypto.ProtectedBody
import org.jooq.DSLContext
import org.jooq.Record
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository
import java.time.OffsetDateTime

@Repository
class JooqMessageChangeRepository(
    private val db: DSLContext,
) : MessageChangeRepository {
    override fun page(
        chatId: ChatId,
        afterSeq: Long,
        throughSeq: Long,
        limit: Int,
    ): MessageChangePage {
        val rows = changes(chatId, afterSeq, throughSeq, limit + 1)
        val cut = cutChangePage(rows, limit, throughSeq, MessageChange::seq) ?: return rows[limit].seq.let { overflow ->
            MessageChangePage(changes(chatId, afterSeq, overflow, null), overflow)
        }
        return MessageChangePage(cut.rows, cut.nextSeq)
    }

    private fun changes(
        chatId: ChatId,
        afterSeq: Long,
        throughSeq: Long,
        limit: Int?,
    ): List<MessageChange> =
        db.select(
            MESSAGE_CHANGES.SEQ,
            MESSAGE_CHANGES.MESSAGE_ID,
            MESSAGE_CHANGES.KIND,
            MESSAGE_CHANGES.SEQUENCE,
            MESSAGE_CHANGES.CLEARED_THROUGH_SEQUENCE,
        ).from(MESSAGE_CHANGES)
            .where(changesBetween(chatId, afterSeq, throughSeq))
            .orderBy(MESSAGE_CHANGES.SEQ, MESSAGE_CHANGES.SEQUENCE)
            .limit(limit ?: Int.MAX_VALUE)
            .fetch {
                it.toModel()
            }

    private fun Record.toModel(): MessageChange = MessageChange(
        seq = get(MESSAGE_CHANGES.SEQ)!!,
        messageId = get(MESSAGE_CHANGES.MESSAGE_ID)?.let(::MessageId),
        kind = MessageChangeKind.valueOf(get(MESSAGE_CHANGES.KIND)!!),
        sequence = get(MESSAGE_CHANGES.SEQUENCE),
        clearedThroughSequence = get(MESSAGE_CHANGES.CLEARED_THROUGH_SEQUENCE),
    )

    private fun changesBetween(
        chatId: ChatId,
        afterSeq: Long,
        throughSeq: Long,
    ) = MESSAGE_CHANGES.CHAT_ID.eq(chatId.value)
        .and(MESSAGE_CHANGES.SEQ.gt(afterSeq))
        .and(MESSAGE_CHANGES.SEQ.le(throughSeq))

    override fun edit(
        chatId: ChatId,
        messageId: MessageId,
        body: ProtectedBody,
        now: OffsetDateTime,
        seq: Long,
    ) {
        val version = body.revision
        require(body.isBoundTo(chatId.value, messageId.value, version)) {
            "Edited body must be protected for its chat, message and revision"
        }
        check(
            db.update(MESSAGES).set(MESSAGES.BODY, body.stored)
                .set(MESSAGES.MESSAGE_VERSION, version)
                .set(MESSAGES.EDITED_AT, now)
                .where(
                    MESSAGES.CHAT_ID.eq(chatId.value),
                    MESSAGES.ID.eq(messageId.value),
                    MESSAGES.MESSAGE_VERSION.eq(version - 1),
                ).execute() ==
                1,
        )
        check(
            db.insertInto(MESSAGE_CHANGES).set(MESSAGE_CHANGES.CHAT_ID, chatId.value)
                .set(MESSAGE_CHANGES.SEQ, seq).set(MESSAGE_CHANGES.MESSAGE_ID, messageId.value)
                .set(
                    MESSAGE_CHANGES.SEQUENCE,
                    DSL.field(db.select(MESSAGES.SEQUENCE).from(MESSAGES).where(MESSAGES.ID.eq(messageId.value))),
                )
                .set(MESSAGE_CHANGES.CHANGED_AT, now).execute() == 1,
        )
    }

    override fun prune(
        before: OffsetDateTime,
        limit: Int,
    ): Int {
        require(limit in 1..1000)
        val candidates = db.selectFrom(MESSAGE_CHANGES).where(MESSAGE_CHANGES.CHANGED_AT.lt(before))
            .orderBy(MESSAGE_CHANGES.CHANGED_AT, MESSAGE_CHANGES.CHAT_ID, MESSAGE_CHANGES.SEQ).limit(limit).fetch()
        if (candidates.isEmpty()) {
            return 0
        }
        val locked = db.select(CHATS.ID).from(CHATS)
            .where(
                CHATS.ID.`in`(
                    candidates.map {
                        it.chatId
                    }.distinct(),
                ),
            ).orderBy(CHATS.ID)
            .forNoKeyUpdate().skipLocked().fetch(CHATS.ID).toSet()
        var removed = 0
        for ((chat, rows) in candidates.filter {
            it.chatId in locked
        }
            .groupBy {
                it.chatId
            }) {
            val floor = rows.maxOf {
                it.seq!!
            }
            check(
                db.update(CHATS).set(CHATS.MUTATION_FLOOR, DSL.greatest(CHATS.MUTATION_FLOOR, DSL.`val`(floor)))
                    .where(CHATS.ID.eq(chat)).execute() == 1,
            )
            removed += db.deleteFrom(MESSAGE_CHANGES)
                .where(MESSAGE_CHANGES.CHAT_ID.eq(chat), MESSAGE_CHANGES.SEQ.le(floor)).execute()
        }
        return removed
    }
}
