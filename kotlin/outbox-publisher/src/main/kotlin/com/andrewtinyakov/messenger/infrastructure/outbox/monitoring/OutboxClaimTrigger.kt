package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

enum class OutboxClaimTrigger(
    val metricValue: String,
) {
    CONNECTED("connected"),
    NOTIFIED("notified"),
    POLL("poll"),
    CONTINUED("continued"),
}
