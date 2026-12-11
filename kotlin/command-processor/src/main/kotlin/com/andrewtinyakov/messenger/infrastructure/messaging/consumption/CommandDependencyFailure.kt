package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

class CommandDependencyFailure(
    val condition: DependencyCondition,
    cause: Throwable,
) : RuntimeException("Command processing dependency is ${condition.metricValue}", cause)
