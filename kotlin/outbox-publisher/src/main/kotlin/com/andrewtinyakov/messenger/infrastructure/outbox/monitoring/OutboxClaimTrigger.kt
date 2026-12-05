package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

enum class OutboxClaimTrigger(
    val metricValue: String,
) {
    STARTED("started"),
    RETRY("retry"),
    NOTIFIED("notified"),
    POLL("poll"),
    CONTINUED("continued"),
}
