package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.PreparedSend
import com.andrewtinyakov.messenger.message.model.SealedSend
import com.andrewtinyakov.messenger.message.model.SendRequest
import com.andrewtinyakov.messenger.message.model.toSendRequest
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.crypto.ProtectedBody
import com.andrewtinyakov.messenger.shared.id.newId
import org.springframework.stereotype.Service

@Service
class MessageSendPreparationService(
    private val protection: MessageProtection,
) {
    internal fun prepare(
        commands: List<SendMessageCommandV1>,
    ): List<PreparedSend> =
        commands.map { command ->
            val request = command.toSendRequest()
            PreparedSend(
                command = command,
                request = request,
                fingerprint = protection.fingerprint(request.fingerprint),
                sealed = sealOrdinary(request),
            )
        }

    internal fun sealNew(
        chatId: ChatId,
        messageId: MessageId,
        body: String,
    ): ProtectedBody = protection.seal(chatId.value, messageId.value, FIRST_REVISION, body)

    internal fun fingerprintMatches(
        send: PreparedSend,
        stored: String,
    ): Boolean = protection.fingerprintMatches(send.request.fingerprint, send.fingerprint, stored)

    private fun sealOrdinary(
        request: SendRequest,
    ): SealedSend? {
        val chatId = request.chatId
        if (chatId == null || request.forwardSource != null || request.bodyRejection != null) {
            return null
        }
        val messageId = MessageId(newId())
        return SealedSend(messageId, sealNew(chatId, messageId, request.body))
    }

    private companion object {
        const val FIRST_REVISION = 1L
    }
}
