package com.andrewtinyakov.messenger.infrastructure.messaging.rabbit

import org.springframework.amqp.core.MessageProperties

enum class DeadLetterReason(
    val wireValue: String,
) {
    REJECTED("rejected"),
    EXPIRED("expired"),
    MAXLEN("maxlen"),
    DELIVERY_LIMIT("delivery_limit"),
    ;

    companion object {
        fun of(
            properties: MessageProperties,
        ): DeadLetterReason {
            val reason = properties.xDeathHeader?.firstOrNull()?.get("reason")?.toString()
            return requireNotNull(
                entries.firstOrNull {
                    it.wireValue == reason
                },
            ) {
                "Command has no known dead-letter reason: $reason"
            }
        }
    }
}
