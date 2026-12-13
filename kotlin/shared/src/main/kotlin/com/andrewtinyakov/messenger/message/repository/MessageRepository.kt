package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.ProtectedMessage
import com.andrewtinyakov.messenger.message.model.RequestId
import com.andrewtinyakov.messenger.message.model.SavedMessage
import com.andrewtinyakov.messenger.message.model.SendResult

interface MessageRepository {
    fun findMessagesForPublication(
        messageIds: List<MessageId>,
    ): List<Message>

    fun findMessagesByIds(
        chatId: ChatId,
        userId: UserId,
        messageIds: List<MessageId>,
    ): List<Message>

    fun findMessage(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId,
    ): Message?

    fun findProtectedMessagesByIds(
        chatId: ChatId,
        userId: UserId,
        messageIds: List<MessageId>,
    ): List<ProtectedMessage>

    fun findProtectedMessage(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId,
    ): ProtectedMessage?

    fun findReply(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId,
    ): Message?

    fun findMessagesAfter(
        chatId: ChatId,
        userId: UserId,
        afterSequence: Long,
        limit: Int,
    ): List<Message>

    fun findMessagesBefore(
        chatId: ChatId,
        userId: UserId,
        beforeSequence: Long?,
        limit: Int,
    ): List<Message>

    fun reserveSends(
        requests: List<SendReservation>,
    ): Set<Pair<UserId, RequestId>>

    fun findSendResult(
        senderId: UserId,
        requestId: RequestId,
    ): SendResult?

    fun findSendResults(
        senderId: UserId,
        requestIds: List<RequestId>,
    ): List<SendResult>

    fun findSendResults(
        requests: Map<UserId, List<RequestId>>,
    ): List<SendResult>

    fun insertSendResult(
        result: SendResult,
    )

    fun insertSavedMessages(
        messages: List<SavedMessage>,
    )
}
