package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import java.time.Duration
import java.util.concurrent.CompletableFuture

internal class SessionReadFlight {
    private val startedAt = System.nanoTime()
    val result = CompletableFuture<AuthenticatedSession?>()

    fun startedWithin(
        window: Duration,
    ): Boolean = System.nanoTime() - startedAt < window.toNanos()
}
