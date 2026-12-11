package com.andrewtinyakov.messenger.auth.repository.session

import java.time.Duration
import java.util.concurrent.CompletableFuture

internal class SessionReadFlight {
    private val startedAt = System.nanoTime()
    val result = CompletableFuture<SharedRead>()

    fun startedWithin(
        window: Duration,
    ): Boolean = System.nanoTime() - startedAt < window.toNanos()
}
