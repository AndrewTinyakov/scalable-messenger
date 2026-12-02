package com.andrewtinyakov.messenger.infrastructure.outbox.backlog

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimRepository
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Service
import java.time.Clock
import java.time.OffsetDateTime

private const val ROW_STATE_WINDOW = 10000

@Service
class OutboxBacklogService(
    private val outboxClaimRepository: OutboxClaimRepository,
    private val metrics: OutboxMetrics,
    private val clock: Clock,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    fun sampleBacklog() {
        try {
            val backlog = outboxClaimRepository.backlog()
            metrics.backlogSampled(backlog.pending, backlog.oldestCreatedAt)
        } catch (error: Exception) {
            metrics.backlogSampleFailed()
            logger.warn("Could not sample outbox backlog", error)
        }
        try {
            val states = outboxClaimRepository.oldestRowStates(OffsetDateTime.now(clock), ROW_STATE_WINDOW)
            metrics.rowStatesSampled(states)
        } catch (error: Exception) {
            metrics.rowStatesSampleFailed()
            logger.warn("Could not sample outbox row states", error)
        }
    }
}
