package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException

internal class SessionReadClaim(
    val led: Map<SessionId, CompletableFuture<AuthenticatedSession?>>,
    private val joined: List<CompletableFuture<AuthenticatedSession?>>,
) {
    val leading: Set<SessionId>
        get() = led.keys

    val joinedCount: Int
        get() = joined.size

    fun awaitJoined(): List<AuthenticatedSession> = joined.mapNotNull { flight ->
        runCatching {
            flight.join()
        }
            .getOrElse { failure ->
                throw if (failure is CompletionException) {
                    failure.cause ?: failure
                } else {
                    failure
                }
            }
    }
}
