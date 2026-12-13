package com.andrewtinyakov.messenger.infrastructure.database

enum class ReplicaReadOutcome(
    val metricValue: String,
) {
    SERVED("served"),
    REJECTED("rejected"),
    INVALIDATED("invalidated"),
    UNAVAILABLE("unavailable"),
    FAILED("failed"),
    EXPIRED("expired"),
}
