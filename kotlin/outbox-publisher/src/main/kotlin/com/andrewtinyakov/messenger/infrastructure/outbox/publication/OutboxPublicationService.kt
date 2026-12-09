package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStage
import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStageRecorder
import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.EventId
import com.andrewtinyakov.messenger.infrastructure.outbox.MAX_EVENT_BYTES
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimLimits
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimRepository
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxBatchOutcome
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimRecorder
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimResult
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTiming
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxPublicationOutcome
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxRetentionReason
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStage
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStageOutcome
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionTemplate
import java.nio.charset.StandardCharsets
import java.time.Clock
import java.time.Duration
import java.time.OffsetDateTime
import java.util.UUID

private val MIN_COMPLETION_BUDGET = Duration.ofSeconds(1)

@Service
class OutboxPublicationService(
    private val outboxClaimRepository: OutboxClaimRepository,
    private val tx: TransactionTemplate,
    private val outboxEventPublisher: OutboxEventPublisher,
    private val metrics: OutboxMetrics,
    private val clock: Clock,
    private val properties: OutboxPublisherProperties,
) {
    private val owner = UUID.randomUUID().toString()
    private val logger = LoggerFactory.getLogger(javaClass)
    private var claims = 0L
    private val completion = GroupCompletion { ids ->
        tx.executeWithoutResult {
            outboxClaimRepository.complete(ids, owner)
        }
    }

    @Synchronized
    fun publishBatch(
        trigger: OutboxClaimTrigger,
        idleWait: Duration,
        publications: RoomPublications,
    ): OutboxBatch {
        val reservation = publications.reserve() ?: return OutboxBatch.EMPTY
        val sample = metrics.started()
        val started = runCatching {
            val deadline = workDeadline()
            val claimed = claimRooms(trigger, idleWait, reservation)
            publications.claimed(
                reservation,
                claimed.sumOf {
                    it.anchors.size
                },
            )
            val rooms = claimed.map(ClaimedRoom::messages)
            if (rooms.isEmpty()) {
                publications.cancel(reservation)
                metrics.batchFinished(sample, OutboxBatchOutcome.EMPTY)
                return OutboxBatch.EMPTY
            }
            val prepared = hydrate(rooms)
            ClaimStart(
                rows = rooms.sumOf(List<OutboxMessage>::size),
                filled = filled(reservation, rooms),
                published = publications.start(
                    reservation,
                    claimed.map { room ->
                        val preparedRows = room.messages.map {
                            checkNotNull(prepared[it.id])
                        }
                        RoomTask(preparedRows.size, room.ordered) {
                            publishClaimedRoom(preparedRows, deadline)
                        }
                    },
                ),
            )
        }
            .getOrElse { error ->
                publications.cancel(reservation)
                metrics.batchFinished(sample, OutboxBatchOutcome.FAILED)
                throw error
            }
        return OutboxBatch(
            started.rows,
            started.published.handle { rooms, error ->
                val result = if (error == null) {
                    summarize(rooms)
                } else {
                    BatchPublication(0, OutboxBatchOutcome.FAILED)
                }
                metrics.batchFinished(sample, result.outcome)
                if (error != null) {
                    throw error
                }
                result.completed
            },
            started.filled,
        )
    }

    private fun filled(
        reservation: RoomReservation,
        rooms: List<List<OutboxMessage>>,
    ): Boolean =
        rooms.size >= reservation.rooms ||
            rooms.sumOf(List<OutboxMessage>::size) >= reservation.rows ||
            rooms.any {
                it.size >= properties.roomBatchSize
            }

    private fun workDeadline(): Long {
        val completionBudget = maxOf(MIN_COMPLETION_BUDGET, properties.publishTimeout.multipliedBy(2))
        return System.nanoTime() + properties.lease.minus(completionBudget).toNanos()
    }

    private fun claimRooms(
        trigger: OutboxClaimTrigger,
        idleWait: Duration,
        reservation: RoomReservation,
    ): List<ClaimedRoom> {
        val claimId = ++claims
        val event = OutboxClaimRecorder.begin()
        val timing = OutboxClaimTiming()
        val now = OffsetDateTime.now(clock)
        val leaseUntil = now.plus(properties.lease)
        val anchorLimit = reservation.rooms
        val limits = OutboxClaimLimits(rooms = anchorLimit, roomRows = properties.roomBatchSize, rows = reservation.rows)
        var statementsStartedAt = now
        val rooms = runCatching {
            observePhase(OutboxStage.CLAIM) {
                try {
                    tx.execute {
                        timing.began()
                        statementsStartedAt = OffsetDateTime.now(clock)
                        try {
                            claimedRooms(outboxClaimRepository.claim(now, limits, owner, leaseUntil))
                        } finally {
                            timing.executed()
                        }
                    }
                } finally {
                    timing.finished()
                }
            }
        }
            .onFailure { error ->
                if (error is Exception) {
                    metrics.claimFinished(trigger, OutboxClaimResult.FAILED)
                    OutboxClaimRecorder.claimed(
                        event,
                        claimId,
                        trigger,
                        idleWait,
                        timing,
                        OutboxClaimResult.FAILED,
                        anchorLimit,
                        emptyList(),
                        emptyList(),
                    )
                }
            }.getOrThrow()
        val anchors = rooms.flatMap {
            it.anchors
        }
        val result = when (anchors.size) {
            0 -> OutboxClaimResult.EMPTY
            in 0 until anchorLimit -> OutboxClaimResult.PARTIAL
            else -> OutboxClaimResult.FULL
        }
        metrics.claimFinished(trigger, result)
        OutboxClaimRecorder.claimed(
            event,
            claimId,
            trigger,
            idleWait,
            timing,
            result,
            anchorLimit,
            anchors,
            rooms.flatMap {
                it.tail
            },
        )
        recordClaimed(rooms, statementsStartedAt)
        return rooms
    }

    private fun claimedRooms(
        rows: List<ClaimedOutboxMessage>,
    ): List<ClaimedRoom> {
        val tails = rows.filterNot(ClaimedOutboxMessage::anchor)
            .groupBy {
                it.message.room
            }
        return rows.filter(ClaimedOutboxMessage::anchor)
            .groupBy {
                it.message.room
            }
            .map { (room, anchors) ->
                ClaimedRoom(anchors, tails[room].orEmpty())
            }
    }

    private fun recordClaimed(
        rooms: List<ClaimedRoom>,
        statementsStartedAt: OffsetDateTime,
    ) {
        val rows = rooms.flatMap {
            it.anchors + it.tail
        }
        if (SendStageRecorder.isEnabled) {
            rows.forEach { row ->
                SendStageRecorder.record(SendStage.OUTBOX_CLAIM_COMMITTED, eventId = row.message.id.value)
            }
        }
        rows.forEach {
            metrics.claimWaited(it, statementsStartedAt)
        }
        metrics.claimed(rows.size)
    }

    private fun hydrate(
        rooms: List<List<OutboxMessage>>,
    ): Map<EventId, OutboxMessage> = observePhase(OutboxStage.HYDRATE) {
        outboxEventPublisher.hydrate(rooms.flatten())
            .associateBy {
                it.id
            }
    }

    private fun summarize(
        published: List<BatchPublication>,
    ): BatchPublication {
        val outcome = if (published.any {
                it.outcome == OutboxBatchOutcome.FAILED
            }
        ) {
            OutboxBatchOutcome.FAILED
        } else {
            OutboxBatchOutcome.WORK
        }
        return BatchPublication(
            published.sumOf {
                it.completed
            },
            outcome,
        )
    }

    private fun publishClaimedRoom(
        rows: List<OutboxMessage>,
        deadline: Long,
    ): BatchPublication {
        val result = observePhase(OutboxStage.PUBLISH, { it.outcome }) {
            publishRoom(rows = rows, deadline = deadline)
        }
        val completed = result.published
        if (completed.isNotEmpty()) {
            runCatching {
                observePhase(OutboxStage.COMPLETE) {
                    completion.complete(completed)
                }
                if (SendStageRecorder.isEnabled) {
                    completed.forEach {
                        SendStageRecorder.record(SendStage.OUTBOX_COMPLETED, eventId = it.value)
                    }
                }
            }
                .onFailure { error ->
                    if (error is Exception) {
                        metrics.retained(OutboxRetentionReason.COMPLETE_FAILURE, completed.size)
                    }
                }.getOrThrow()
        }
        val failed = result.outcome == OutboxStageOutcome.FAILURE || result.outcome == OutboxStageOutcome.CANCELLED
        return BatchPublication(
            completed.size,
            if (failed) {
                OutboxBatchOutcome.FAILED
            } else {
                OutboxBatchOutcome.WORK
            },
        )
    }

    private fun publishRoom(
        rows: List<OutboxMessage>,
        deadline: Long,
    ): RoomPublication {
        val published = ArrayList<EventId>(rows.size)
        for (row in rows) {
            if (Thread.currentThread().isInterrupted) {
                metrics.retained(OutboxRetentionReason.INTERRUPTED, rows.size - published.size)
                return RoomPublication(published, OutboxStageOutcome.CANCELLED)
            }
            if (deadline - System.nanoTime() < properties.publishTimeout.toNanos()) {
                metrics.retained(OutboxRetentionReason.DEADLINE, rows.size - published.size)
                return RoomPublication(published, OutboxStageOutcome.DEADLINE)
            }
            val publishSample = metrics.started()
            var outcome = OutboxPublicationOutcome.FAILURE
            try {
                runCatching {
                    require(row.payload.toByteArray(StandardCharsets.UTF_8).size <= MAX_EVENT_BYTES) {
                        "Outbox event exceeds publication byte limit"
                    }
                    metrics.publicationAttempted(row, OffsetDateTime.now(clock))
                    outboxEventPublisher.publish(message = row)
                    outcome = OutboxPublicationOutcome.SUCCESS
                    published.add(row.id)
                    metrics.published()
                }
                    .onFailure { error ->
                        if (error !is Exception) {
                            throw error
                        }
                        metrics.publishFailed()
                        logger.error("Outbox publication failed for event {}", row.id, error)
                        metrics.retained(OutboxRetentionReason.PUBLISH_FAILURE, rows.size - published.size)
                        return RoomPublication(published, OutboxStageOutcome.FAILURE)
                    }
            } finally {
                metrics.publicationFinished(publishSample, outcome)
            }
        }
        return RoomPublication(published, OutboxStageOutcome.SUCCESS)
    }

    private inline fun <T> observePhase(
        phase: OutboxStage,
        outcome: (T) -> OutboxStageOutcome = { OutboxStageOutcome.SUCCESS },
        action: () -> T,
    ): T {
        val sample = metrics.started()
        var result = OutboxStageOutcome.FAILURE
        try {
            return action()
                .also {
                    result = outcome(it)
                }
        } finally {
            metrics.stageFinished(sample, phase, result)
        }
    }
}
