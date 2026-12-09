package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.infrastructure.database.generated.Routines
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGE_PINS
import com.andrewtinyakov.messenger.infrastructure.database.generated.tables.Messages
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.asReply
import com.andrewtinyakov.messenger.message.model.pin.PinScope
import com.andrewtinyakov.messenger.message.model.pin.PinnedMessage
import com.andrewtinyakov.messenger.message.model.pin.PinnedMessageView
import com.andrewtinyakov.messenger.message.model.pin.VisiblePins
import org.jooq.Condition
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository

@Repository
class JooqMessagePinRepository(
    private val db: DSLContext,
) : MessagePinRepository {
    override fun lock(
        chatId: ChatId,
    ) =
        Routines.acquireTransactionLock(db.configuration(), "message-pins:${chatId.value}")

    override fun recordSharedChange(
        chatId: ChatId,
        seq: Long,
    ) {
        check(db.update(CHATS).set(CHATS.PINS_SEQ, seq).where(CHATS.ID.eq(chatId.value)).execute() == 1)
    }

    override fun count(
        chatId: ChatId,
        viewerId: UserId?,
    ): Int =
        db.fetchCount(MESSAGE_PINS, MESSAGE_PINS.CHAT_ID.eq(chatId.value).and(scope(viewerId)))

    override fun pin(
        chatId: ChatId,
        sequence: Long,
        viewerId: UserId?,
    ): Boolean =
        db.insertInto(MESSAGE_PINS)
            .set(MESSAGE_PINS.CHAT_ID, chatId.value)
            .set(MESSAGE_PINS.SEQUENCE, sequence)
            .set(MESSAGE_PINS.VIEWER_ID, viewerId?.value)
            .onConflictDoNothing()
            .execute() == 1

    override fun unpin(
        chatId: ChatId,
        sequence: Long,
        viewerId: UserId,
    ): Set<PinScope> =
        removedScopes(MESSAGE_PINS.CHAT_ID.eq(chatId.value).and(MESSAGE_PINS.SEQUENCE.eq(sequence)).and(viewable(viewerId)))

    override fun unpinAll(
        chatId: ChatId,
        viewerId: UserId,
    ): Set<PinScope> =
        removedScopes(MESSAGE_PINS.CHAT_ID.eq(chatId.value).and(viewable(viewerId)))

    private fun removedScopes(
        condition: Condition,
    ): Set<PinScope> = db.deleteFrom(MESSAGE_PINS).where(condition)
        .returningResult(MESSAGE_PINS.VIEWER_ID)
        .fetch {
            it.toModel()
        }
        .toSet()

    override fun visiblePins(
        chatId: ChatId,
        viewerId: UserId,
        beforeSequence: Long?,
        limit: Int,
    ): VisiblePins? {
        val shared = DSL.boolOr(MESSAGE_PINS.VIEWER_ID.isNull).`as`("shared")
        val pinned = DSL.name("pinned").`as`(
            DSL.select(MESSAGES.ID, MESSAGES.SEQUENCE, shared)
                .from(MESSAGE_PINS)
                .join(MESSAGES).on(MESSAGES.CHAT_ID.eq(MESSAGE_PINS.CHAT_ID), MESSAGES.SEQUENCE.eq(MESSAGE_PINS.SEQUENCE))
                .where(visiblePins(chatId, viewerId))
                .groupBy(MESSAGES.ID, MESSAGES.SEQUENCE),
        )
        val pinnedId = pinned.field(MESSAGES.ID)!!
        val pinnedSequence = pinned.field(MESSAGES.SEQUENCE)!!
        val pinnedShared = pinned.field(shared)!!
        val page = DSL.name("pin_page").`as`(
            DSL.select(pinnedId)
                .from(pinned)
                .where(
                    beforeSequence?.let {
                        pinnedSequence.lt(it)
                    } ?: DSL.trueCondition(),
                )
                .orderBy(pinnedSequence.desc())
                .limit(limit),
        )
        val pageId = page.field(pinnedId)!!
        val message = MESSAGES.`as`("pinned_message")
        val reply = MESSAGES.`as`("reply")
        val member = DSL.name("membership").`as`(
            DSL.selectOne()
                .from(CHAT_MEMBERS)
                .join(CHATS).on(CHATS.ID.eq(CHAT_MEMBERS.CHAT_ID))
                .where(CHAT_MEMBERS.CHAT_ID.eq(chatId.value), CHAT_MEMBERS.USER_ID.eq(viewerId.value), CHATS.DELETED_AT.isNull),
        )
        val rows = db.with(pinned, page, member)
            .select(listOf(pinnedId, pinnedSequence, pinnedShared) + message.fields() + reply.fields())
            .from(member)
            .leftJoin(pinned).on(DSL.trueCondition())
            .leftJoin(page).on(pageId.eq(pinnedId))
            .leftJoin(message).on(message.ID.eq(pageId))
            .leftJoin(reply).on(
                message.DELETED_AT.isNull,
                reply.ID.eq(message.REPLY_TO_MESSAGE_ID),
                reply.CHAT_ID.eq(chatId.value),
                visibleMessage(chatId, viewerId, reply.SEQUENCE),
            )
            .orderBy(pinnedSequence.desc())
            .fetch()
        if (rows.isEmpty()) {
            return null
        }
        val visible = rows.filter {
            it.get(pinnedId) != null
        }
        return VisiblePins(
            pinnedIds = visible.map {
                it.toModel(pinnedId)
            },
            page = visible.filter {
                it.get(message.ID) != null
            }
                .map {
                    it.toModel(pinnedId, pinnedSequence, pinnedShared, message, reply)
                },
        )
    }

    private fun Record.toModel(
        pinnedId: Field<String>,
    ): MessageId = MessageId(get(pinnedId)!!)

    private fun Record.toModel(
        pinnedId: Field<String>,
        pinnedSequence: Field<Long>,
        pinnedShared: Field<Boolean>,
        message: Messages,
        reply: Messages,
    ): PinnedMessageView = PinnedMessageView(
        pin = PinnedMessage(
            MessageId(get(pinnedId)!!),
            get(pinnedSequence)!!,
            if (get(pinnedShared) == true) {
                PinScope.EVERYONE
            } else {
                PinScope.SELF
            },
        ),
        message = toModel(message).copy(
            reply = get(reply.ID)
                ?.let {
                    toModel(reply).asReply()
                },
        ),
    )

    private fun Record.toModel(
        table: Messages,
    ): Message = Message(
        id = MessageId(get(table.ID)!!),
        chatId = ChatId(get(table.CHAT_ID)!!),
        sequence = get(table.SEQUENCE)!!,
        senderId = UserId(get(table.SENDER_ID)!!),
        body = get(table.BODY)!!,
        createdAt = get(table.CREATED_AT)!!,
        messageVersion = get(table.MESSAGE_VERSION)!!,
        editedAt = get(table.EDITED_AT),
        deletedAt = get(table.DELETED_AT),
        replyToMessageId = get(table.REPLY_TO_MESSAGE_ID)?.let(::MessageId),
        forwardedFromUserId = get(table.FORWARDED_FROM_USER_ID)?.let(::UserId),
    )

    private fun Record.toModel(): PinScope = if (get(MESSAGE_PINS.VIEWER_ID) == null) {
        PinScope.EVERYONE
    } else {
        PinScope.SELF
    }

    override fun exists(
        chatId: ChatId,
        sequence: Long,
        viewerId: UserId?,
    ): Boolean =
        db.fetchExists(
            MESSAGE_PINS,
            MESSAGE_PINS.CHAT_ID.eq(chatId.value).and(MESSAGE_PINS.SEQUENCE.eq(sequence)).and(scope(viewerId)),
        )

    private fun visiblePins(
        chatId: ChatId,
        viewerId: UserId,
    ): Condition = MESSAGE_PINS.CHAT_ID.eq(chatId.value)
        .and(viewable(viewerId))
        .and(MESSAGES.DELETED_AT.isNull)
        .and(visibleMessage(chatId, viewerId, MESSAGE_PINS.SEQUENCE))

    private fun viewable(
        viewerId: UserId,
    ): Condition = MESSAGE_PINS.VIEWER_ID.isNull.or(MESSAGE_PINS.VIEWER_ID.eq(viewerId.value))

    private fun scope(
        viewerId: UserId?,
    ): Condition = viewerId?.let {
        MESSAGE_PINS.VIEWER_ID.eq(it.value)
    } ?: MESSAGE_PINS.VIEWER_ID.isNull
}
