package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

internal enum class CommandConsumptionOutcome {
    PERMANENT_FAILURE,
    RETRY,
    DEPENDENCY_UNAVAILABLE,
    ACKNOWLEDGED,
    ;

    val metricValue: String get() = name.lowercase()
}
