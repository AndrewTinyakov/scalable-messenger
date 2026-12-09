package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.config.MAX_SESSION_CACHE_TTL
import com.andrewtinyakov.messenger.auth.config.SESSION_CLOCK_SKEW_ALLOWANCE
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.repository.session.SessionCache
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.util.concurrent.locks.LockSupport

private val maximumLeaseAge = MAX_SESSION_CACHE_TTL.plus(SESSION_CLOCK_SKEW_ALLOWANCE)

@Service
class SessionTerminationService(
    private val cache: SessionCache,
) {
    fun afterDeletion(
        sessionIds: Collection<SessionId>,
        mayBeActive: Boolean,
    ) {
        if (sessionIds.isEmpty()) {
            return
        }
        val drainUntil = System.nanoTime() + maximumLeaseAge.toNanos()
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                override fun beforeCommit(
                    readOnly: Boolean,
                ) {
                    if (mayBeActive) {
                        var remaining = drainUntil - System.nanoTime()
                        while (remaining > 0) {
                            check(!Thread.interrupted()) {
                                "Session deletion interrupted before cache entries expired"
                            }
                            LockSupport.parkNanos(remaining)
                            remaining = drainUntil - System.nanoTime()
                        }
                    }
                }

                override fun afterCommit() = cache.invalidate(sessionIds)
            },
        )
    }
}
