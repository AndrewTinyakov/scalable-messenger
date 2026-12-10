package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

enum class OutboxDiscardReason(
    val metricValue: String,
) {
    OVERSIZED("oversized"),
}
