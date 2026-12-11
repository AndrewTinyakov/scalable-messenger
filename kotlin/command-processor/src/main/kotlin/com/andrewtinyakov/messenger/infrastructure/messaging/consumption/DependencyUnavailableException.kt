package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

class DependencyUnavailableException(
    cause: Throwable,
) : RuntimeException("Command processing dependency is unavailable", cause)
