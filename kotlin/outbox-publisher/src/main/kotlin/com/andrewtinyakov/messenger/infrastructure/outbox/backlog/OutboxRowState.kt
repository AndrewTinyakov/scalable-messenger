package com.andrewtinyakov.messenger.infrastructure.outbox.backlog

enum class OutboxRowState(
    val metricValue: String,
) {
    CLAIMABLE("claimable"),
    LEASED("leased"),
    BLOCKED("blocked"),
}
