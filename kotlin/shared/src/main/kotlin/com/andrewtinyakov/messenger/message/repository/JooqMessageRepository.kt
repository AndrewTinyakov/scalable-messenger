package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.generated.messaging.event.SendRejectionReason
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SEND_REQUESTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.tables.records.MessagesRecord
import com.andrewtinyakov.messenger.infrastructure.database.generated.tables.records.SendRequestsRecord
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.ProtectedMessage
import com.andrewtinyakov.messenger.message.model.RequestId
import com.andrewtinyakov.messenger.message.model.SavedMessage
import com.andrewtinyakov.messenger.message.model.SendBatch
import com.andrewtinyakov.messenger.message.model.SendResult
import com.andrewtinyakov.messenger.message.model.SendResultStatus
import com.andrewtinyakov.messenger.message.model.open
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.crypto.ProtectedBody
import org.jooq.DSLContext
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.SendRejectionReason as DbSendRejectionReason
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.SendResultStatus as DbSendResultStatus

@Repository
class JooqMessageRepository(
    private val db: DSLContext,
    private val protection: MessageProtection,
) : MessageRepository {
    override fun findMessagesForPublication(
        messageIds: List<MessageId>,
    ): List<Message> {
        require(messageIds.size <= Message.MAX_LOOKUP_IDS)
        if (messageIds.isEmpty()) {
            return emptyList()
        }
        return db.select(MESSAGES.asterisk()).from(MESSAGES).join(CHATS).on(CHATS.ID.eq(MESSAGES.CHAT_ID))
            .where(
                MESSAGES.ID.`in`(
                    messageIds.map {
                        it.value
                    },
                ),
                CHATS.DELETED_AT.isNull,
                MESSAGES.SEQUENCE.gt(CHATS.CLEARED_THROUGH_SEQUENCE),
            )
            .fetchInto(MESSAGES)
            .map {
                protection.open(it.toModel())
            }
    }

    override fun reserveSends(
        requests: List<SendReservation>,
    ): Set<Pair<UserId, RequestId>> {
        val insert = db.insertInto(
            SEND_REQUESTS,
            SEND_REQUESTS.SENDER_ID,
            SEND_REQUESTS.REQUEST_ID,
            SEND_REQUESTS.CHAT_ID,
            SEND_REQUESTS.RECIPIENT_ID,
            SEND_REQUESTS.FINGERPRINT,
        )
        requests.sortedWith(compareBy({ it.senderId.value }, { it.requestId.value }))
            .forEach {
                insert.values(it.senderId.value, it.requestId.value, it.chatId?.value, it.recipientId?.value, it.fingerprint)
            }
        return insert.onConflict(SEND_REQUESTS.SENDER_ID, SEND_REQUESTS.REQUEST_ID).doNothing()
            .returningResult(SEND_REQUESTS.SENDER_ID, SEND_REQUESTS.REQUEST_ID)
            .fetchSet {
                UserId(it.get(SEND_REQUESTS.SENDER_ID)!!) to RequestId(it.get(SEND_REQUESTS.REQUEST_ID)!!)
            }
    }

    override fun findSendResult(
        senderId: UserId,
        requestId: RequestId,
    ): SendResult? =
        db.selectFrom(SEND_REQUESTS)
            .where(
                SEND_REQUESTS.SENDER_ID.eq(senderId.value),
                SEND_REQUESTS.REQUEST_ID.eq(requestId.value),
            ).fetchOne()?.toModel()

    override fun findSendResults(
        senderId: UserId,
        requestIds: List<RequestId>,
    ): List<SendResult> {
        if (requestIds.isEmpty()) {
            return emptyList()
        }
        return db.selectFrom(SEND_REQUESTS)
            .where(
                SEND_REQUESTS.SENDER_ID.eq(senderId.value),
                SEND_REQUESTS.REQUEST_ID.`in`(
                    requestIds.map {
                        it.value
                    },
                ),
            )
            .fetch {
                it.toModel()
            }
    }

    override fun insertSendResult(
        result: SendResult,
    ) =
        check(finalizeResults(listOf(result)).execute() == 1)

    override fun findSendResults(
        requests: Map<UserId, List<RequestId>>,
    ): List<SendResult> {
        if (requests.isEmpty()) {
            return emptyList()
        }
        return db.selectFrom(SEND_REQUESTS)
            .where(
                DSL.or(
                    requests.map { (sender, ids) ->
                        SEND_REQUESTS.SENDER_ID.eq(sender.value)
                            .and(SEND_REQUESTS.REQUEST_ID.`in`(ids.map(RequestId::value)))
                    },
                ),
            )
            .fetch {
                it.toModel()
            }
    }

    private fun finalizeResults(
        results: List<SendResult>,
    ) = results.fold(
        db.insertInto(
            SEND_REQUESTS,
            SEND_REQUESTS.SENDER_ID,
            SEND_REQUESTS.REQUEST_ID,
            SEND_REQUESTS.CHAT_ID,
            SEND_REQUESTS.RECIPIENT_ID,
            SEND_REQUESTS.FINGERPRINT,
            SEND_REQUESTS.STATUS,
            SEND_REQUESTS.MESSAGE_ID,
            SEND_REQUESTS.SEQUENCE,
            SEND_REQUESTS.REASON,
        ),
    ) { insert, result ->
        insert.values(
            result.senderId.value,
            result.requestId.value,
            result.chatId?.value,
            result.recipientId?.value,
            result.fingerprint,
            DbSendResultStatus.valueOf(result.status.name),
            result.messageId?.value,
            result.sequence,
            result.reason?.let {
                DbSendRejectionReason.valueOf(it.name)
            },
        )
    }.onConflict(SEND_REQUESTS.SENDER_ID, SEND_REQUESTS.REQUEST_ID).doUpdate()
        .set(SEND_REQUESTS.CHAT_ID, DSL.excluded(SEND_REQUESTS.CHAT_ID))
        .set(SEND_REQUESTS.STATUS, DSL.excluded(SEND_REQUESTS.STATUS))
        .set(SEND_REQUESTS.MESSAGE_ID, DSL.excluded(SEND_REQUESTS.MESSAGE_ID))
        .set(SEND_REQUESTS.SEQUENCE, DSL.excluded(SEND_REQUESTS.SEQUENCE))
        .set(SEND_REQUESTS.REASON, DSL.excluded(SEND_REQUESTS.REASON))
        .where(SEND_REQUESTS.STATUS.isNull)

    override fun insertSavedMessages(
        messages: List<SavedMessage>,
    ) {
        if (messages.isEmpty()) {
            return
        }
        require(messages.size <= SendBatch.MAX_SIZE) {
            "Saved message batch must contain at most ${SendBatch.MAX_SIZE} messages"
        }
        val messageInsert = db.insertInto(
            MESSAGES,
            MESSAGES.ID,
            MESSAGES.CHAT_ID,
            MESSAGES.SEQUENCE,
            MESSAGES.SENDER_ID,
            MESSAGES.BODY,
            MESSAGES.CREATED_AT,
            MESSAGES.REPLY_TO_MESSAGE_ID,
            MESSAGES.FORWARDED_FROM_USER_ID,
        )
        for ((message, _) in messages) {
            messageInsert.values(
                message.id.value,
                message.chatId.value,
                message.sequence,
                message.senderId.value,
                message.body.stored,
                message.createdAt,
                message.replyToMessageId?.value,
                message.forwardedFromUserId?.value,
            )
        }
        val resultInsert = finalizeResults(
            messages.map {
                it.result
            },
        )
        check(
            db.batch(messageInsert, resultInsert).execute()
                .all {
                    it == messages.size
                },
        )
    }

    override fun findMessagesAfter(
        chatId: ChatId,
        userId: UserId,
        afterSequence: Long,
        limit: Int,
    ): List<Message> =
        db.selectFrom(MESSAGES)
            .where(
                MESSAGES.CHAT_ID.eq(chatId.value),
                MESSAGES.SEQUENCE.gt(afterSequence),
                visibleToMember(chatId = chatId, userId = userId),
            )
            .orderBy(MESSAGES.SEQUENCE)
            .limit(limit)
            .fetch()
            .let {
                hydrate(it, userId)
            }

    override fun findMessagesBefore(
        chatId: ChatId,
        userId: UserId,
        beforeSequence: Long?,
        limit: Int,
    ): List<Message> =
        db.selectFrom(MESSAGES)
            .where(MESSAGES.CHAT_ID.eq(chatId.value), visibleToMember(chatId = chatId, userId = userId))
            .and(
                beforeSequence?.let {
                    MESSAGES.SEQUENCE.lt(it)
                } ?: DSL.trueCondition(),
            )
            .orderBy(MESSAGES.SEQUENCE.desc())
            .limit(limit)
            .fetch()
            .let {
                hydrate(it, userId)
            }

    private fun visibleToMember(
        chatId: ChatId,
        userId: UserId,
    ) = visibleMessage(chatId, userId, MESSAGES.SEQUENCE)

    override fun findMessagesByIds(
        chatId: ChatId,
        userId: UserId,
        messageIds: List<MessageId>,
    ): List<Message> = findProtectedMessagesByIds(chatId, userId, messageIds).map(protection::open)

    override fun findProtectedMessagesByIds(
        chatId: ChatId,
        userId: UserId,
        messageIds: List<MessageId>,
    ): List<ProtectedMessage> {
        require(messageIds.size <= Message.MAX_LOOKUP_IDS)
        if (messageIds.isEmpty()) {
            return emptyList()
        }
        return db.selectFrom(MESSAGES)
            .where(
                MESSAGES.CHAT_ID.eq(chatId.value),
                MESSAGES.ID.`in`(
                    messageIds.map {
                        it.value
                    },
                ),
                visibleToMember(chatId, userId),
            )
            .fetch()
            .let {
                hydrateProtected(it, userId)
            }
    }

    override fun findMessage(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId,
    ): Message? =
        findProtectedMessage(chatId, userId, messageId)?.let(protection::open)

    override fun findProtectedMessage(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId,
    ): ProtectedMessage? =
        db.selectFrom(MESSAGES)
            .where(MESSAGES.CHAT_ID.eq(chatId.value), MESSAGES.ID.eq(messageId.value), visibleToMember(chatId, userId))
            .fetch()
            .let {
                hydrateProtected(it, userId)
            }.singleOrNull()

    override fun findReply(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId,
    ): Message? =
        findMessage(chatId, userId, messageId)
            ?.takeIf {
                it.deletedAt == null
            }

    private fun hydrate(
        rows: List<MessagesRecord>,
        userId: UserId,
    ): List<Message> = hydrateProtected(rows, userId).map(protection::open)

    private fun hydrateProtected(
        rows: List<MessagesRecord>,
        userId: UserId,
    ): List<ProtectedMessage> {
        val targets = rows.filter {
            it.deletedAt == null
        }
            .mapNotNull {
                it.replyToMessageId
            }.distinct()
        val replies = if (targets.isEmpty()) {
            emptyMap()
        } else {
            db.selectFrom(MESSAGES)
                .where(
                    MESSAGES.ID.`in`(targets),
                    MESSAGES.CHAT_ID.eq(rows.first().chatId),
                    visibleMessage(ChatId(rows.first().chatId!!), userId, MESSAGES.SEQUENCE),
                ).fetch()
                .associateBy {
                    it.id
                }
        }
        return rows.map { row ->
            val parent = if (row.deletedAt == null) {
                replies[row.replyToMessageId]
            } else {
                null
            }
            row.toModel().copy(reply = parent?.toModel())
        }
    }

    private fun MessagesRecord.toModel(): ProtectedMessage =
        ProtectedMessage(
            id = MessageId(id!!),
            chatId = ChatId(chatId!!),
            sequence = sequence!!,
            senderId = UserId(senderId!!),
            body = ProtectedBody.fromStorage(chatId!!, id!!, messageVersion!!, body!!),
            createdAt = createdAt!!,
            messageVersion = messageVersion!!,
            editedAt = editedAt,
            deletedAt = deletedAt,
            replyToMessageId = replyToMessageId?.let(::MessageId),
            forwardedFromUserId = forwardedFromUserId?.let(::UserId),
        )

    private fun SendRequestsRecord.toModel(): SendResult =
        SendResult(
            senderId = UserId(senderId!!),
            requestId = RequestId(requestId!!),
            chatId = chatId?.let(::ChatId),
            recipientId = recipientId?.let(::UserId),
            fingerprint = fingerprint!!,
            status = SendResultStatus.valueOf(status!!.name),
            messageId = messageId?.let(::MessageId),
            sequence = sequence,
            reason = reason?.let {
                SendRejectionReason.valueOf(it.name)
            },
        )
}
