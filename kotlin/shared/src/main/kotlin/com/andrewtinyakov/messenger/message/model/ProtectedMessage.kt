package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.crypto.ProtectedBody
import java.time.OffsetDateTime

data class ProtectedMessage(
    val id: MessageId,
    val chatId: ChatId,
    val sequence: Long,
    val senderId: UserId,
    val body: ProtectedBody,
    val createdAt: OffsetDateTime,
    val messageVersion: Long = 1,
    val editedAt: OffsetDateTime? = null,
    val deletedAt: OffsetDateTime? = null,
    val replyToMessageId: MessageId? = null,
    val forwardedFromUserId: UserId? = null,
    val reply: ProtectedMessage? = null,
) {
    init {
        require(sequence > 0) {
            "Message sequence must be positive"
        }
        require(body.isBoundTo(chatId.value, id.value, messageVersion)) {
            "Message body must be protected for its chat, message and revision"
        }
        require(reply == null || reply.id == replyToMessageId) {
            "Reply must match the referenced message"
        }
    }
}

fun MessageProtection.open(
    message: ProtectedMessage,
): Message = Message(
    id = message.id,
    chatId = message.chatId,
    sequence = message.sequence,
    senderId = message.senderId,
    body = open(message.body),
    createdAt = message.createdAt,
    messageVersion = message.messageVersion,
    editedAt = message.editedAt,
    deletedAt = message.deletedAt,
    reply = message.reply?.let {
        open(it).asReply()
    },
    replyToMessageId = message.replyToMessageId,
    forwardedFromUserId = message.forwardedFromUserId,
)
