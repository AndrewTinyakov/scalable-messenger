package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap

internal class SessionReadFlights(
    private val joinWindow: Duration,
) {
    private val inFlight = ConcurrentHashMap<SessionReadKey, SessionReadFlight>()

    fun claim(
        authorities: Map<SessionId, RedisAuthority>,
    ): SessionReadClaim {
        val led = mutableMapOf<SessionReadKey, SessionReadFlight>()
        val joined = mutableMapOf<SessionId, CompletableFuture<SharedRead>>()
        authorities.forEach { (sessionId, authority) ->
            val key = SessionReadKey(sessionId, authority)
            val candidate = SessionReadFlight()
            val flight = inFlight.merge(key, candidate) { existing, _ ->
                existing.takeIf {
                    it.startedWithin(joinWindow)
                } ?: candidate
            }
            if (flight === candidate) {
                led[key] = candidate
            } else {
                joined[sessionId] = checkNotNull(flight).result
            }
        }
        return SessionReadClaim(led, joined)
    }

    fun lead(
        claim: SessionReadClaim,
        read: () -> PrimaryRead,
    ): List<AuthenticatedSession> = runCatching(read)
        .onSuccess { primary ->
            val byId = primary.sessions.associateBy(AuthenticatedSession::sessionId)
            settle(claim) { sessionId, result ->
                result.complete(
                    if (primary.shareable) {
                        SharedRead.Answered(byId[sessionId])
                    } else {
                        SharedRead.Unshared
                    },
                )
            }
        }
        .onFailure { failure ->
            settle(claim) { _, result ->
                result.completeExceptionally(failure)
            }
        }
        .getOrThrow()
        .sessions

    private fun settle(
        claim: SessionReadClaim,
        finish: (SessionId, CompletableFuture<SharedRead>) -> Unit,
    ) {
        claim.led.forEach { (key, flight) ->
            inFlight.remove(key, flight)
            finish(key.sessionId, flight.result)
        }
    }
}
