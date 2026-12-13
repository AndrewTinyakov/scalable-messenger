package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1

internal data class PreparedSend(
    val command: SendMessageCommandV1,
    val request: SendRequest,
    val fingerprint: String,
    val sealed: SealedSend?,
) {
    init {
        require(sealed == null || (request.forwardSource == null && sealed.body.chatId == request.chatId?.value)) {
            "Only ordinary sends to an existing chat are sealed before the transaction"
        }
    }

    val key: Pair<UserId, RequestId> get() = request.key
}
