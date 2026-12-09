package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.repository.directory.hidden
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import org.jooq.CommonTableExpression
import org.jooq.Field
import org.jooq.Record
import org.jooq.Table
import org.jooq.impl.DSL

internal object VisibilitySnapshotTable {
    private const val NAME = "snapshot"
    val TABLE: Table<Record> = DSL.table(DSL.name(NAME))
    val SNAPSHOT_SEQUENCE: Field<Long> = DSL.field(DSL.name(NAME, "snapshot_sequence"), Long::class.java)
    val MUTATION_SEQ: Field<Long> = DSL.field(DSL.name(NAME, "mutation_seq"), Long::class.java)
    val MUTATION_FLOOR: Field<Long> = DSL.field(DSL.name(NAME, "mutation_floor"), Long::class.java)
    val VISIBILITY_SEQ: Field<Long> = DSL.field(DSL.name(NAME, "visibility_seq"), Long::class.java)
    val MEMBER_CLEARED: Field<Long> = DSL.field(DSL.name(NAME, "member_cleared"), Long::class.java)
    val CHAT_CLEARED: Field<Long> = DSL.field(DSL.name(NAME, "chat_cleared"), Long::class.java)
    val HIDDEN_CHAT: Field<Boolean> = DSL.field(DSL.name(NAME, "hidden_chat"), Boolean::class.java)
    val FLOOR: Field<Long> = DSL.field(DSL.name(NAME, "floor_sequence"), Long::class.java)
    val START: Field<Long> = DSL.field(DSL.name(NAME, "start_sequence"), Long::class.java)
    val STATE: List<Field<*>> = listOf(
        SNAPSHOT_SEQUENCE,
        MUTATION_SEQ,
        MUTATION_FLOOR,
        VISIBILITY_SEQ,
        MEMBER_CLEARED,
        CHAT_CLEARED,
        HIDDEN_CHAT,
    )

    fun of(
        chatId: ChatId,
        userId: UserId,
        start: (Field<Long>) -> Field<Long> = {
            it
        },
    ): CommonTableExpression<*> {
        val snapshotSequence = CHATS.NEXT_SEQUENCE.minus(1L)
        return DSL.name(NAME).`as`(
            DSL.select(
                snapshotSequence.`as`(SNAPSHOT_SEQUENCE.name),
                mutationSeq(chatId).`as`(MUTATION_SEQ.name),
                CHATS.MUTATION_FLOOR.`as`(MUTATION_FLOOR.name),
                CHAT_MEMBERS.VISIBILITY_SEQ.`as`(VISIBILITY_SEQ.name),
                CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE.`as`(MEMBER_CLEARED.name),
                CHATS.CLEARED_THROUGH_SEQUENCE.`as`(CHAT_CLEARED.name),
                DSL.field(hidden(CHAT_MEMBERS)).`as`(HIDDEN_CHAT.name),
                DSL.greatest(CHAT_MEMBERS.CLEARED_THROUGH_SEQUENCE, CHATS.CLEARED_THROUGH_SEQUENCE).`as`(FLOOR.name),
                start(snapshotSequence).`as`(START.name),
            )
                .from(CHATS)
                .join(CHAT_MEMBERS)
                .on(CHAT_MEMBERS.CHAT_ID.eq(CHATS.ID))
                .where(CHATS.ID.eq(chatId.value), CHAT_MEMBERS.USER_ID.eq(userId.value), CHATS.DELETED_AT.isNull),
        )
    }
}
