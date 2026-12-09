package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.messaging.SessionOutbox
import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.model.SessionSummary
import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.repository.SessionRepository
import com.andrewtinyakov.messenger.auth.repository.UserRepository
import com.andrewtinyakov.messenger.shared.web.ApiErrorCode
import com.andrewtinyakov.messenger.shared.web.notFound
import com.andrewtinyakov.messenger.shared.web.unauthorized
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionTemplate
import java.time.Clock
import java.time.OffsetDateTime

private const val LISTED_SESSIONS_LIMIT = 100

@Service
class SessionManagementService(
    private val sessionRepository: SessionRepository,
    private val userRepository: UserRepository,
    private val sessionOutbox: SessionOutbox,
    private val sessionTermination: SessionTerminationService,
    private val clock: Clock,
    private val tx: TransactionTemplate,
) {
    fun listSessions(
        userId: UserId,
    ): List<SessionSummary> =
        sessionRepository.findUserSessions(userId = userId, now = OffsetDateTime.now(clock), limit = LISTED_SESSIONS_LIMIT)

    fun revokeSession(
        caller: AuthenticatedSession,
        sessionId: SessionId,
    ) = tx.executeWithoutResult {
        lockAccountForCaller(caller)
        val deleted = sessionRepository.deleteUserSession(userId = caller.userId, sessionId = sessionId) ?: notFound()
        sessionTermination.afterDeletion(listOf(sessionId), mayBeActive = deleted.expiresAt > clock.instant())
        sessionOutbox.enqueueRevoked(userId = caller.userId, sessionIds = listOf(sessionId))
    }

    fun revokeOtherSessions(
        caller: AuthenticatedSession,
    ): Int =
        tx.execute {
            lockAccountForCaller(caller)
            val revoked = sessionRepository.deleteOtherUserSessions(userId = caller.userId, keptSessionId = caller.sessionId)
            sessionTermination.afterDeletion(revoked, mayBeActive = true)
            sessionOutbox.enqueueRevoked(userId = caller.userId, sessionIds = revoked)
            revoked.size
        }

    private fun lockAccountForCaller(
        caller: AuthenticatedSession,
    ) {
        userRepository.findPasswordHashForUpdate(userId = caller.userId) ?: callerRevoked()
        val current = sessionRepository.findSession(sessionId = caller.sessionId, now = OffsetDateTime.now(clock))
        if (current?.userId != caller.userId) {
            callerRevoked()
        }
    }

    private fun callerRevoked(): Nothing = unauthorized(ApiErrorCode.UNAUTHORIZED, "Session expired or invalid")
}
