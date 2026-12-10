package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.monitoring.SessionCacheMetrics
import com.andrewtinyakov.messenger.auth.monitoring.SessionLookupOutcome
import com.andrewtinyakov.messenger.auth.repository.SessionRepository
import com.andrewtinyakov.messenger.auth.repository.session.SessionCache
import com.andrewtinyakov.messenger.auth.repository.session.SessionCacheLookup
import org.springframework.dao.CannotAcquireLockException
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.time.Clock
import java.time.OffsetDateTime
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.ConcurrentHashMap

@Service
class SessionValidationService(
    private val sessionRepository: SessionRepository,
    private val cache: SessionCache,
    private val metrics: SessionCacheMetrics,
    private val clock: Clock,
) {
    private val primaryReads = ConcurrentHashMap<SessionId, CompletableFuture<AuthenticatedSession?>>()

    fun findActive(
        sessionId: SessionId,
    ): AuthenticatedSession? = findActive(listOf(sessionId)).singleOrNull()

    fun findActive(
        sessionIds: Collection<SessionId>,
    ): List<AuthenticatedSession> {
        if (sessionIds.isEmpty()) {
            return emptyList()
        }
        val lookup = if (TransactionSynchronizationManager.isActualTransactionActive()) {
            null
        } else {
            cache.find(sessionIds)
        }
        val now = OffsetDateTime.now(clock)
        if (lookup == null) {
            return sessionRepository.findSessions(sessionIds, now).filterActive()
        }
        val cached = lookup.sessions
        metrics.lookedUp(SessionLookupOutcome.HIT, cached.size)
        val missing = sessionIds.distinct().filterNot(cached::containsKey)
        if (missing.isEmpty()) {
            return cached.values.toList()
        }
        val (shareable, unshared) = missing.partition(lookup.fillAuthorities::containsKey)
        val led = mutableMapOf<SessionId, CompletableFuture<AuthenticatedSession?>>()
        val joined = mutableListOf<CompletableFuture<AuthenticatedSession?>>()
        for (sessionId in shareable) {
            val flight = CompletableFuture<AuthenticatedSession?>()
            val existing = primaryReads.putIfAbsent(sessionId, flight)
            if (existing == null) {
                led[sessionId] = flight
            } else {
                joined += existing
            }
        }
        val reads = unshared + led.keys
        metrics.lookedUp(SessionLookupOutcome.MISS, reads.size)
        metrics.lookedUp(SessionLookupOutcome.COALESCED, joined.size)
        val sessions = runCatching {
            readPrimary(reads, now, lookup)
        }
            .getOrElse { failure ->
                led.forEach { (sessionId, flight) ->
                    primaryReads.remove(sessionId, flight)
                    flight.completeExceptionally(failure)
                }
                throw failure
            }
        val readSessions = sessions.associateBy(AuthenticatedSession::sessionId)
        led.forEach { (sessionId, flight) ->
            primaryReads.remove(sessionId, flight)
            flight.complete(readSessions[sessionId])
        }
        val shared = joined.mapNotNull(::awaitRead)
        return (cached.values + sessions + shared).filterActive()
    }

    private fun readPrimary(
        sessionIds: List<SessionId>,
        now: OffsetDateTime,
        lookup: SessionCacheLookup,
    ): List<AuthenticatedSession> {
        if (sessionIds.isEmpty()) {
            return emptyList()
        }
        return runCatching {
            sessionRepository.findCacheableSessions(sessionIds, now)
        }
            .onSuccess {
                cache.fill(it, readStartedAt = now.toInstant(), fillAuthorities = lookup.fillAuthorities)
            }
            .getOrElse { failure ->
                if (failure !is CannotAcquireLockException) {
                    throw failure
                }
                sessionRepository.findSessions(sessionIds, OffsetDateTime.now(clock))
            }
    }

    private fun awaitRead(
        flight: CompletableFuture<AuthenticatedSession?>,
    ): AuthenticatedSession? = runCatching {
        flight.join()
    }
        .getOrElse { failure ->
            throw if (failure is CompletionException) {
                failure.cause ?: failure
            } else {
                failure
            }
        }

    private fun List<AuthenticatedSession>.filterActive(): List<AuthenticatedSession> {
        val now = clock.instant()
        return filter {
            it.expiresAt > now
        }
    }
}
