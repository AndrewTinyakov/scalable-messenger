package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.shared.crypto.ProtectedBody

internal data class SealedSend(
    val messageId: MessageId,
    val body: ProtectedBody,
) {
    init {
        require(body.messageId == messageId.value) {
            "A new message is sealed for its own ID"
        }
        require(body.revision == 1L) {
            "A new message is sealed for its first revision"
        }
    }
}
