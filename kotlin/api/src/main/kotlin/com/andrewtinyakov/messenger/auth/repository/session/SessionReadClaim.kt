package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

internal class SessionReadClaim(
    val led: Map<SessionReadKey, SessionReadFlight>,
    private val joined: Map<SessionId, CompletableFuture<AuthenticatedSession?>>,
) {
    val leading: List<SessionId>
        get() = led.keys.map(SessionReadKey::sessionId)

    val joinedCount: Int
        get() = joined.size

    fun awaitJoined(
        timeout: Duration,
    ): JoinedReads {
        val deadline = System.nanoTime() + timeout.toNanos()
        val sessions = mutableListOf<AuthenticatedSession>()
        val unanswered = mutableListOf<SessionId>()
        joined.forEach { (sessionId, flight) ->
            runCatching {
                flight.get(maxOf(deadline - System.nanoTime(), 0), TimeUnit.NANOSECONDS)
            }
                .onSuccess { session ->
                    session?.let(sessions::add)
                }
                .onFailure { failure ->
                    when (failure) {
                        is TimeoutException -> unanswered += sessionId
                        is ExecutionException -> throw failure.cause ?: failure
                        else -> throw failure
                    }
                }
        }
        return JoinedReads(sessions, unanswered)
    }
}
