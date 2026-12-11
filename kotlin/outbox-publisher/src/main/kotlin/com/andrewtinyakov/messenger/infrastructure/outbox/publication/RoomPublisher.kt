package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.EventId
import com.andrewtinyakov.messenger.infrastructure.outbox.MAX_EVENT_BYTES
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxDiscardReason
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxPublicationOutcome
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStageOutcome
import org.slf4j.LoggerFactory
import java.nio.charset.StandardCharsets
import java.time.Clock
import java.time.OffsetDateTime

internal class RoomPublisher(
    private val outboxEventPublisher: OutboxEventPublisher,
    private val metrics: OutboxMetrics,
    private val clock: Clock,
    private val properties: OutboxPublisherProperties,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    fun publishRoom(
        rows: List<OutboxMessage>,
        deadline: Long,
    ): RoomPublication {
        val published = ArrayList<EventId>(rows.size)
        val discarded = ArrayList<EventId>()
        for (row in rows) {
            if (!Thread.currentThread().isInterrupted && discardOversized(row)) {
                discarded.add(row.id)
                continue
            }
            val stop = when {
                Thread.currentThread().isInterrupted -> RoomPublicationStop.INTERRUPTED
                deadline - System.nanoTime() < properties.publishTimeout.toNanos() -> RoomPublicationStop.DEADLINE
                !publishRow(row) -> RoomPublicationStop.PUBLISH_FAILURE
                else -> null
            }
            if (stop != null) {
                metrics.retained(stop.reason, rows.size - published.size - discarded.size)
                return RoomPublication(published, discarded, stop.outcome)
            }
            published.add(row.id)
        }
        return RoomPublication(published, discarded, OutboxStageOutcome.SUCCESS)
    }

    private fun discardOversized(
        row: OutboxMessage,
    ): Boolean {
        val bytes = row.payload.toByteArray(StandardCharsets.UTF_8).size
        if (bytes <= MAX_EVENT_BYTES) {
            return false
        }
        metrics.discarded(OutboxDiscardReason.OVERSIZED)
        logger.error(
            "Outbox event {} for room {} is discarded because its {} bytes exceed the {} byte publication limit",
            row.id,
            row.room,
            bytes,
            MAX_EVENT_BYTES,
        )
        return true
    }

    private fun publishRow(
        row: OutboxMessage,
    ): Boolean {
        val sample = metrics.started()
        var outcome = OutboxPublicationOutcome.FAILURE
        try {
            return runCatching {
                metrics.publicationAttempted(row, OffsetDateTime.now(clock))
                outboxEventPublisher.publish(message = row)
                outcome = OutboxPublicationOutcome.SUCCESS
                metrics.published()
            }
                .onFailure { error ->
                    if (error !is Exception) {
                        throw error
                    }
                    metrics.publishFailed()
                    logger.error("Outbox publication failed for event {}", row.id, error)
                }.isSuccess
        } finally {
            metrics.publicationFinished(sample, outcome)
        }
    }
}
