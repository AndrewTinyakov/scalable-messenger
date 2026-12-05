package com.andrewtinyakov.messenger.chat.repository.state

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.model.ChatState
import com.andrewtinyakov.messenger.chat.repository.directory.hidden
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_READ_PROGRESS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.USERS
import com.andrewtinyakov.messenger.message.repository.mutationSeq
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository

@Repository
class JooqChatStateRepository(
    private val db: DSLContext,
) : ChatStateRepository {
    override fun find(
        chatId: ChatId,
        userId: UserId,
    ): ChatState? {
        val own = DSL.select(CHAT_READ_PROGRESS.THROUGH_SEQUENCE).from(CHAT_READ_PROGRESS)
            .where(CHAT_READ_PROGRESS.CHAT_ID.eq(chatId.value), CHAT_READ_PROGRESS.USER_ID.eq(userId.value))
        val other = DSL.select(CHAT_READ_PROGRESS.THROUGH_SEQUENCE).from(CHAT_READ_PROGRESS)
            .where(
                CHAT_READ_PROGRESS.CHAT_ID.eq(chatId.value),
                CHAT_READ_PROGRESS.USER_ID.ne(userId.value),
                CHAT_READ_PROGRESS.ACTIVE_MEMBERSHIP.isTrue,
            )
            .orderBy(CHAT_READ_PROGRESS.THROUGH_SEQUENCE.desc()).limit(1)
        val mutationSeq = mutationSeq(chatId)
        val hidden = DSL.field(hidden(CHAT_MEMBERS))
        val ownReadThrough = DSL.coalesce(own.asField<Long>(), DSL.inline(0L))
        val otherReadThrough = DSL.coalesce(other.asField<Long>(), DSL.inline(0L))
        return db.select(
            CHATS.NEXT_SEQUENCE,
            CHATS.PINS_SEQ,
            CHATS.MUTATION_FLOOR,
            mutationSeq,
            CHAT_MEMBERS.MEMBER_SEQ,
            CHAT_MEMBERS.VISIBILITY_SEQ,
            CHAT_MEMBERS.PINS_SEQ,
            CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE,
            CHATS.CLEARED_THROUGH_SEQUENCE,
            hidden,
            ownReadThrough,
            otherReadThrough,
            USERS.EVENT_SEQ,
        ).from(CHATS)
            .join(CHAT_MEMBERS).on(CHAT_MEMBERS.CHAT_ID.eq(CHATS.ID))
            .join(USERS).on(USERS.ID.eq(CHAT_MEMBERS.USER_ID))
            .where(CHATS.ID.eq(chatId.value), CHAT_MEMBERS.USER_ID.eq(userId.value), CHATS.DELETED_AT.isNull)
            .fetchOne()?.toModel(mutationSeq, hidden, ownReadThrough, otherReadThrough)
    }

    private fun Record.toModel(
        mutationSeq: Field<Long>,
        hidden: Field<Boolean>,
        ownReadThrough: Field<Long>,
        otherReadThrough: Field<Long>,
    ): ChatState = ChatState(
        lastSeq = get(CHATS.NEXT_SEQUENCE)!! - 1,
        pinsSeq = get(CHATS.PINS_SEQ)!!,
        mutationFloor = get(CHATS.MUTATION_FLOOR)!!,
        mutationSeq = get(mutationSeq)!!,
        memberSeq = get(CHAT_MEMBERS.MEMBER_SEQ)!!,
        visibilitySeq = get(CHAT_MEMBERS.VISIBILITY_SEQ)!!,
        memberPinsSeq = get(CHAT_MEMBERS.PINS_SEQ)!!,
        clearedThroughSequence = get(CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE)!!,
        globalClearedThroughSequence = get(CHATS.CLEARED_THROUGH_SEQUENCE)!!,
        hidden = get(hidden) == true,
        ownReadThrough = get(ownReadThrough)!!,
        otherReadThrough = get(otherReadThrough)!!,
        userSeq = get(USERS.EVENT_SEQ)!!,
    )
}
