package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.repository.SessionRepository
import com.andrewtinyakov.messenger.auth.repository.session.SessionCache
import org.springframework.dao.CannotAcquireLockException
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.time.Clock
import java.time.OffsetDateTime

@Service
class SessionValidationService(
    private val sessionRepository: SessionRepository,
    private val cache: SessionCache,
    private val clock: Clock,
) {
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
        val missing = sessionIds.filterNot(cached::containsKey)
        if (missing.isEmpty()) {
            return cached.values.toList()
        }
        val sessions = runCatching {
            sessionRepository.findCacheableSessions(missing, now)
        }
            .onSuccess {
                cache.fill(it, readStartedAt = now.toInstant(), fillAuthorities = lookup.fillAuthorities)
            }
            .getOrElse { failure ->
                if (failure !is CannotAcquireLockException) {
                    throw failure
                }
                sessionRepository.findSessions(missing, OffsetDateTime.now(clock))
            }
        return (cached.values + sessions).filterActive()
    }

    private fun List<AuthenticatedSession>.filterActive(): List<AuthenticatedSession> {
        val now = clock.instant()
        return filter {
            it.expiresAt > now
        }
    }
}
