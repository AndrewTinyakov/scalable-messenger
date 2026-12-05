package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

enum class OutboxClaimWaitBasis(
    val metricValue: String,
) {
    CREATED("created"),
    LEASE_EXPIRY("lease_expiry"),
}
