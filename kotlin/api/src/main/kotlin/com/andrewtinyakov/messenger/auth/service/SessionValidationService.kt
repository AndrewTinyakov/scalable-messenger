package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.config.SessionCacheProperties
import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.monitoring.SessionCacheMetrics
import com.andrewtinyakov.messenger.auth.monitoring.SessionLookupOutcome
import com.andrewtinyakov.messenger.auth.repository.SessionRepository
import com.andrewtinyakov.messenger.auth.repository.session.SessionCache
import com.andrewtinyakov.messenger.auth.repository.session.SessionCacheLookup
import com.andrewtinyakov.messenger.auth.repository.session.SessionReadFlights
import org.springframework.dao.CannotAcquireLockException
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.time.Clock
import java.time.OffsetDateTime

@Service
class SessionValidationService(
    private val sessionRepository: SessionRepository,
    private val cache: SessionCache,
    private val cacheProperties: SessionCacheProperties,
    private val metrics: SessionCacheMetrics,
    private val clock: Clock,
) {
    private val readFlights = SessionReadFlights()

    fun findActive(
        sessionId: SessionId,
    ): AuthenticatedSession? = findActive(listOf(sessionId)).singleOrNull()

    fun findActive(
        sessionIds: Collection<SessionId>,
    ): List<AuthenticatedSession> {
        if (sessionIds.isEmpty()) {
            return emptyList()
        }
        val lookup = cacheLookup(sessionIds)
            ?: return sessionRepository.findSessions(sessionIds, OffsetDateTime.now(clock)).filterActive()
        metrics.lookedUp(SessionLookupOutcome.HIT, lookup.sessions.size)
        val missing = sessionIds.distinct().filterNot(lookup.sessions::containsKey)
        return (lookup.sessions.values + readMissing(missing, lookup)).filterActive()
    }

    private fun cacheLookup(
        sessionIds: Collection<SessionId>,
    ): SessionCacheLookup? = if (TransactionSynchronizationManager.isActualTransactionActive()) {
        null
    } else {
        cache.find(sessionIds)
    }

    private fun readMissing(
        missing: List<SessionId>,
        lookup: SessionCacheLookup,
    ): List<AuthenticatedSession> {
        if (missing.isEmpty()) {
            return emptyList()
        }
        val (shareable, unshared) = missing.partition(lookup.fillAuthorities::containsKey)
        val claim = readFlights.claim(shareable)
        metrics.lookedUp(SessionLookupOutcome.MISS, unshared.size + claim.leading.size)
        metrics.lookedUp(SessionLookupOutcome.COALESCED, claim.joinedCount)
        val read = readFlights.lead(claim) {
            readPrimary(unshared + claim.leading, lookup)
        }
        val joined = claim.awaitJoined(cacheProperties.joinTimeout)
        return read + joined.sessions + readUnanswered(joined.unanswered)
    }

    private fun readUnanswered(
        sessionIds: List<SessionId>,
    ): List<AuthenticatedSession> {
        if (sessionIds.isEmpty()) {
            return emptyList()
        }
        metrics.joinTimedOut(sessionIds.size)
        return sessionRepository.findSessions(sessionIds, OffsetDateTime.now(clock))
    }

    private fun readPrimary(
        sessionIds: List<SessionId>,
        lookup: SessionCacheLookup,
    ): List<AuthenticatedSession> {
        if (sessionIds.isEmpty()) {
            return emptyList()
        }
        val readStartedAt = OffsetDateTime.now(clock)
        return runCatching {
            sessionRepository.findCacheableSessions(sessionIds, readStartedAt)
        }
            .onSuccess {
                cache.fill(it, readStartedAt = readStartedAt.toInstant(), fillAuthorities = lookup.fillAuthorities)
            }
            .getOrElse { failure ->
                if (failure !is CannotAcquireLockException) {
                    throw failure
                }
                sessionRepository.findSessions(sessionIds, OffsetDateTime.now(clock))
            }
    }

    private fun List<AuthenticatedSession>.filterActive(): List<AuthenticatedSession> {
        val now = clock.instant()
        return filter {
            it.expiresAt > now
        }
    }
}
