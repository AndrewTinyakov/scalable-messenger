package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

enum class DependencyCondition {
    SATURATED,
    UNAVAILABLE,
    ;

    val metricValue: String get() = name.lowercase()
}
