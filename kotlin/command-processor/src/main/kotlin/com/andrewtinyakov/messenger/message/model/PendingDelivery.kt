package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import org.springframework.amqp.core.Message

internal sealed interface PendingDelivery {
    data class Single(
        val send: PendingSend,
    ) : PendingDelivery

    data class Envelope(
        val message: Message,
        val commands: List<SendMessageCommandV1>,
        val started: Long,
    ) : PendingDelivery
}
