package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

enum class OutboxClaimResult(
    val metricValue: String,
) {
    EMPTY("empty"),
    PARTIAL("partial"),
    FULL("full"),
    FAILED("failed"),
}
