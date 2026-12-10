package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap

internal class SessionReadFlights {
    private val inFlight = ConcurrentHashMap<SessionId, CompletableFuture<AuthenticatedSession?>>()

    fun claim(
        sessionIds: Collection<SessionId>,
    ): SessionReadClaim {
        val led = mutableMapOf<SessionId, CompletableFuture<AuthenticatedSession?>>()
        val joined = mutableMapOf<SessionId, CompletableFuture<AuthenticatedSession?>>()
        sessionIds.forEach { sessionId ->
            val flight = CompletableFuture<AuthenticatedSession?>()
            val existing = inFlight.putIfAbsent(sessionId, flight)
            if (existing == null) {
                led[sessionId] = flight
            } else {
                joined[sessionId] = existing
            }
        }
        return SessionReadClaim(led, joined)
    }

    fun lead(
        claim: SessionReadClaim,
        read: () -> List<AuthenticatedSession>,
    ): List<AuthenticatedSession> = runCatching(read)
        .onSuccess { sessions ->
            val byId = sessions.associateBy(AuthenticatedSession::sessionId)
            settle(claim) { sessionId, flight ->
                flight.complete(byId[sessionId])
            }
        }
        .onFailure { failure ->
            settle(claim) { _, flight ->
                flight.completeExceptionally(failure)
            }
        }
        .getOrThrow()

    private fun settle(
        claim: SessionReadClaim,
        finish: (SessionId, CompletableFuture<AuthenticatedSession?>) -> Unit,
    ) {
        claim.led.forEach { (sessionId, flight) ->
            inFlight.remove(sessionId, flight)
            finish(sessionId, flight)
        }
    }
}
