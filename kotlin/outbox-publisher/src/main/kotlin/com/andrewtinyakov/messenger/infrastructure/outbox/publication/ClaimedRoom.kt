package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage

data class ClaimedRoom(
    val anchors: List<ClaimedOutboxMessage>,
    val tail: List<ClaimedOutboxMessage>,
) {
    val messages: List<OutboxMessage>
        get() = (anchors + tail).map {
            it.message
        }

    val ordered: Boolean
        get() = anchors.first().message.groupPublicationOrder != null
}
