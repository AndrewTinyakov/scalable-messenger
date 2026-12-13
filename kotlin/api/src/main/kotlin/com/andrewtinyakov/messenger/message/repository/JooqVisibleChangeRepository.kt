package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGE_CHANGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.tables.Messages
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.asReply
import com.andrewtinyakov.messenger.message.model.change.MessageChange
import com.andrewtinyakov.messenger.message.model.change.MessageChangeKind
import com.andrewtinyakov.messenger.message.model.change.VisibleChange
import com.andrewtinyakov.messenger.message.model.change.VisibleChanges
import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.CHAT_CLEARED
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.HIDDEN_CHAT
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MEMBER_CLEARED
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MUTATION_FLOOR
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MUTATION_SEQ
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.SNAPSHOT_SEQUENCE
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.VISIBILITY_SEQ
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import org.jooq.DSLContext
import org.jooq.Record
import org.jooq.Table
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository

@Repository
class JooqVisibleChangeRepository(
    private val db: DSLContext,
    private val protection: MessageProtection,
) : VisibleChangeRepository {
    override fun page(
        chatId: ChatId,
        userId: UserId,
        afterSeq: Long,
        limit: Int,
    ): VisibleChanges? {
        val snapshot = VisibilitySnapshotTable.of(chatId, userId)
        val changes = DSL.lateral(
            DSL.select(
                MESSAGE_CHANGES.SEQ,
                MESSAGE_CHANGES.MESSAGE_ID,
                MESSAGE_CHANGES.KIND,
                MESSAGE_CHANGES.SEQUENCE,
                MESSAGE_CHANGES.CLEARED_THROUGH_SEQUENCE,
            )
                .from(MESSAGE_CHANGES)
                .where(
                    MESSAGE_CHANGES.CHAT_ID.eq(chatId.value),
                    MESSAGE_CHANGES.SEQ.gt(afterSeq),
                    MESSAGE_CHANGES.SEQ.le(SNAPSHOT_SEQUENCE),
                    DSL.`val`(afterSeq).ge(MUTATION_FLOOR),
                    DSL.`val`(afterSeq).le(SNAPSHOT_SEQUENCE),
                )
                .orderBy(MESSAGE_CHANGES.SEQ, MESSAGE_CHANGES.SEQUENCE)
                .limit(limit + 1),
        ).`as`("changes")
        val changeSeq = changes.field(MESSAGE_CHANGES.SEQ)!!
        val changeSequence = changes.field(MESSAGE_CHANGES.SEQUENCE)!!
        val current = MESSAGES.`as`("current")
        val reply = MESSAGES.`as`("reply")
        val rows = db.with(snapshot)
            .select(VisibilitySnapshotTable.STATE + changes.fields() + current.fields() + reply.fields())
            .from(VisibilitySnapshotTable.TABLE)
            .leftJoin(changes).on(DSL.trueCondition())
            .leftJoin(current).on(
                current.CHAT_ID.eq(chatId.value),
                current.ID.eq(changes.field(MESSAGE_CHANGES.MESSAGE_ID)),
                visibleMessage(chatId, userId, current.SEQUENCE),
            )
            .leftJoin(reply).on(
                current.DELETED_AT.isNull,
                reply.ID.eq(current.REPLY_TO_MESSAGE_ID),
                reply.CHAT_ID.eq(chatId.value),
                visibleMessage(chatId, userId, reply.SEQUENCE),
            )
            .orderBy(changeSeq, changeSequence)
            .fetch()
        val first = rows.firstOrNull() ?: return null
        return first.toModel(
            rows.filter {
                it.get(changeSeq) != null
            }
                .map {
                    it.toModel(changes, current, reply)
                },
        )
    }

    private fun Record.toModel(
        changes: List<VisibleChange>,
    ): VisibleChanges = VisibleChanges(
        snapshot = VisibilitySnapshot(
            snapshotSequence = get(SNAPSHOT_SEQUENCE)!!,
            mutationSeq = get(MUTATION_SEQ)!!,
            mutationFloor = get(MUTATION_FLOOR)!!,
            visibilitySeq = get(VISIBILITY_SEQ)!!,
            clearedThroughSequence = get(MEMBER_CLEARED)!!,
            globalClearedThroughSequence = get(CHAT_CLEARED)!!,
            hidden = get(HIDDEN_CHAT) == true,
        ),
        changes = changes,
    )

    private fun Record.toModel(
        changes: Table<*>,
        current: Messages,
        reply: Messages,
    ): VisibleChange = VisibleChange(
        change = MessageChange(
            seq = get(changes.field(MESSAGE_CHANGES.SEQ))!!,
            messageId = get(changes.field(MESSAGE_CHANGES.MESSAGE_ID))?.let(::MessageId),
            kind = MessageChangeKind.valueOf(get(changes.field(MESSAGE_CHANGES.KIND))!!),
            sequence = get(changes.field(MESSAGE_CHANGES.SEQUENCE)),
            clearedThroughSequence = get(changes.field(MESSAGE_CHANGES.CLEARED_THROUGH_SEQUENCE)),
        ),
        current = get(current.ID)
            ?.let {
                toModel(current).copy(
                    reply = get(reply.ID)
                        ?.let {
                            toModel(reply).asReply()
                        },
                )
            },
    )

    private fun Record.toModel(
        table: Messages,
    ): Message = Message(
        id = MessageId(get(table.ID)!!),
        chatId = ChatId(get(table.CHAT_ID)!!),
        sequence = get(table.SEQUENCE)!!,
        senderId = UserId(get(table.SENDER_ID)!!),
        body = protection.decrypt(get(table.CHAT_ID)!!, get(table.ID)!!, get(table.MESSAGE_VERSION)!!, get(table.BODY)!!),
        createdAt = get(table.CREATED_AT)!!,
        messageVersion = get(table.MESSAGE_VERSION)!!,
        editedAt = get(table.EDITED_AT),
        deletedAt = get(table.DELETED_AT),
        replyToMessageId = get(table.REPLY_TO_MESSAGE_ID)?.let(::MessageId),
        forwardedFromUserId = get(table.FORWARDED_FROM_USER_ID)?.let(::UserId),
    )
}
