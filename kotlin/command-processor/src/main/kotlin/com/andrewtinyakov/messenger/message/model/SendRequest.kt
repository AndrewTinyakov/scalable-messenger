package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageBatchCommandV1
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.generated.messaging.event.SendRejectionReason
import com.andrewtinyakov.messenger.shared.crypto.sha256

internal data class SendRequest(
    val chatId: ChatId?,
    val recipientId: UserId?,
    val requestId: RequestId,
    val senderId: UserId,
    val body: String,
    val replyToMessageId: MessageId?,
    val forwardSource: ForwardSource? = null,
) {
    val key: Pair<UserId, RequestId> get() = senderId to requestId

    val fingerprint: String by lazy(LazyThreadSafetyMode.NONE) {
        val target = chatId?.value ?: "direct:${recipientId?.value}"
        val reply = replyToMessageId
        val forward = forwardSource
        if (forward != null) {
            sha256("forward-v1\u0000$target\u0000${senderId.value}\u0000${forward.chatId.value}\u0000${forward.messageId.value}\u0000$body")
        } else if (reply == null) {
            sha256("$target\u0000${senderId.value}\u0000$body")
        } else {
            sha256("reply-v1\u0000$target\u0000${senderId.value}\u0000${reply.value}\u0000$body")
        }
    }

    val draftReferenceRejection: SendRejectionReason?
        get() = when {
            recipientId == null -> null
            replyToMessageId != null -> SendRejectionReason.INVALID_REPLY_TARGET
            forwardSource != null -> SendRejectionReason.INVALID_FORWARD_SOURCE
            else -> null
        }

    val bodyRejection: SendRejectionReason?
        get() = when {
            body.isBlank() -> SendRejectionReason.EMPTY_BODY
            body.codePointCount(0, body.length) > Message.MAX_BODY_LENGTH -> SendRejectionReason.BODY_TOO_LONG
            forwardSource == null && !Message.isStorable(body) -> SendRejectionReason.PROCESSING_FAILED
            else -> null
        }
}

internal fun SendMessageCommandV1.toSendRequest(): SendRequest {
    require(version == 1) {
        "Unsupported command version"
    }
    require((chatId == null) != (recipientId == null)) {
        "Exactly one chat target is required"
    }
    require((forwardFromChatId == null) == (forwardFromMessageId == null)) {
        "A forward needs both its source chat and message"
    }
    return SendRequest(
        chatId = chatId?.let(::ChatId),
        recipientId = recipientId?.let(::UserId),
        requestId = RequestId(requestId),
        senderId = UserId(senderId),
        body = body,
        replyToMessageId = replyToMessageId?.let(::MessageId),
        forwardSource = forwardFromChatId?.let {
            ForwardSource(ChatId(it), MessageId(forwardFromMessageId!!))
        },
    )
}

internal fun SendMessageBatchCommandV1.toCommands(): List<SendMessageCommandV1> {
    require(items.size in 1..SendBatch.MAX_SIZE) {
        "Send envelope must contain 1 to ${SendBatch.MAX_SIZE} items"
    }
    require((chatId == null) != (recipientId == null)) {
        "Exactly one chat target is required"
    }
    return items.map { item ->
        SendMessageCommandV1(
            version = version,
            chatId = chatId,
            recipientId = recipientId,
            requestId = item.requestId,
            senderId = senderId,
            body = item.body,
            sentAt = sentAt,
            replyToMessageId = item.replyToMessageId,
            forwardFromChatId = item.forwardFromChatId,
            forwardFromMessageId = item.forwardFromMessageId,
        )
    }
}
