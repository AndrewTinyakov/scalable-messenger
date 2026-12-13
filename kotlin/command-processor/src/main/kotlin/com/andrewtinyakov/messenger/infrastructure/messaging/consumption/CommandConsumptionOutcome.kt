package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

internal enum class CommandConsumptionOutcome {
    PERMANENT_FAILURE,
    RETRY,
    DEPENDENCY_UNAVAILABLE,
    DEPENDENCY_SATURATED,
    ACKNOWLEDGED,
    ;

    val metricValue: String get() = name.lowercase()

    companion object {
        fun of(
            condition: DependencyCondition,
        ): CommandConsumptionOutcome = when (condition) {
            DependencyCondition.UNAVAILABLE -> DEPENDENCY_UNAVAILABLE
            DependencyCondition.SATURATED -> DEPENDENCY_SATURATED
        }
    }
}
