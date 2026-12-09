package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.config.AuthProperties
import com.andrewtinyakov.messenger.auth.repository.SessionRepository
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionTemplate
import java.time.Clock
import java.time.OffsetDateTime

@Service
class SessionCleanupService(
    private val sessionRepository: SessionRepository,
    private val sessionTermination: SessionTerminationService,
    private val properties: AuthProperties,
    private val clock: Clock,
    private val tx: TransactionTemplate,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    fun deleteExpiredSessions() {
        runCatching {
            val now = OffsetDateTime.now(clock)
            val batchSize = properties.sessionCleanupBatchSize
            while (deleteBatch(now, batchSize) == batchSize) {
                Thread.yield()
            }
        }
            .onFailure { error ->
                if (error !is RuntimeException) {
                    throw error
                }
                logger.warn("Expired session cleanup will retry", error)
            }
    }

    private fun deleteBatch(
        now: OffsetDateTime,
        batchSize: Int,
    ): Int = tx.execute {
        val deleted = sessionRepository.deleteExpired(now, batchSize)
        sessionTermination.afterDeletion(deleted, mayBeActive = false)
        deleted.size
    }
}
