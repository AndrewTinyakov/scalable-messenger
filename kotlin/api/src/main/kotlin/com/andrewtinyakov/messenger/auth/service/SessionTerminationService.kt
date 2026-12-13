package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.repository.session.SessionCache
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager

@Service
class SessionTerminationService(
    private val cache: SessionCache,
) {
    fun afterDeletion(
        sessionIds: Collection<SessionId>,
    ) {
        if (sessionIds.isEmpty()) {
            return
        }
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                override fun beforeCommit(
                    readOnly: Boolean,
                ) = cache.fenceRevokedSessions(sessionIds)
            },
        )
    }
}
