package com.andrewtinyakov.messenger.infrastructure.database

interface ReplicaRoute {
    fun servableUntilNanos(): Long?

    fun <T> on(
        block: () -> T,
    ): T
}
