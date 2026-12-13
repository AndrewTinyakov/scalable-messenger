package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.generated.messaging.event.SendRejectionReason

internal sealed interface SendDecision {
    val send: PreparedSend

    data class Repeated(
        override val send: PreparedSend,
        val previousFingerprint: String,
    ) : SendDecision

    data class Rejected(
        override val send: PreparedSend,
        val reason: SendRejectionReason,
    ) : SendDecision

    data class Accepted(
        override val send: PreparedSend,
    ) : SendDecision
}
