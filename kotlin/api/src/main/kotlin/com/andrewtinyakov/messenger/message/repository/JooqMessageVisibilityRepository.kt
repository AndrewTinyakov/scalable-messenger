package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.repository.directory.hidden
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository

@Repository
class JooqMessageVisibilityRepository(
    private val db: DSLContext,
) : MessageVisibilityRepository {
    override fun snapshot(
        chatId: ChatId,
        userId: UserId,
    ): VisibilitySnapshot? {
        val mutationSeq = mutationSeq(chatId)
        val hidden = DSL.field(hidden(CHAT_MEMBERS))
        return db.select(
            CHATS.NEXT_SEQUENCE,
            mutationSeq,
            CHATS.MUTATION_FLOOR,
            CHAT_MEMBERS.VISIBILITY_SEQ,
            CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE,
            CHATS.CLEARED_THROUGH_SEQUENCE,
            hidden,
        ).from(CHATS).join(CHAT_MEMBERS).on(CHAT_MEMBERS.CHAT_ID.eq(CHATS.ID))
            .where(CHATS.ID.eq(chatId.value), CHAT_MEMBERS.USER_ID.eq(userId.value), CHATS.DELETED_AT.isNull)
            .fetchOne()?.toModel(mutationSeq, hidden)
    }

    private fun Record.toModel(
        mutationSeq: Field<Long>,
        hidden: Field<Boolean>,
    ): VisibilitySnapshot = VisibilitySnapshot(
        snapshotSequence = get(CHATS.NEXT_SEQUENCE)!! - 1,
        mutationSeq = get(mutationSeq)!!,
        mutationFloor = get(CHATS.MUTATION_FLOOR)!!,
        visibilitySeq = get(CHAT_MEMBERS.VISIBILITY_SEQ)!!,
        clearedThroughSequence = get(CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE)!!,
        globalClearedThroughSequence = get(CHATS.CLEARED_THROUGH_SEQUENCE)!!,
        hidden = get(hidden) == true,
    )
}
