package com.andrewtinyakov.messenger.deletion.service

import com.andrewtinyakov.messenger.deletion.config.HistoryPurgeProperties
import com.andrewtinyakov.messenger.deletion.monitoring.DeletionMetrics
import com.andrewtinyakov.messenger.deletion.repository.HistoryPurgeRepository
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionTemplate

@Service
class HistoryPurgeService(
    private val historyPurgeRepository: HistoryPurgeRepository,
    private val properties: HistoryPurgeProperties,
    private val tx: TransactionTemplate,
    private val metrics: DeletionMetrics,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    fun runBatch(): Int? = metrics.timePurgeBatch {
        tx.execute {
            historyPurgeRepository.purge(properties.batchSize)
        }
    }

    fun purgeDeletedHistory() {
        try {
            runCatching {
                for (attempt in 0 until properties.maxBatchesPerRun) {
                    if (runBatch() == null) {
                        break
                    }
                }
                repeat(properties.personalCleanupBatchesPerRun) {
                    tx.execute {
                        historyPurgeRepository.cleanupPersonal(properties.personalCleanupBatchSize)
                    }
                }
            }
                .onFailure { error ->
                    if (error !is RuntimeException) {
                        throw error
                    }
                    logger.warn("History cleanup will retry", error)
                }
        } finally {
            val backlog = historyPurgeRepository.backlog()
            metrics.purgeBacklog(backlog.sampledJobs, backlog.oldest)
        }
    }
}
