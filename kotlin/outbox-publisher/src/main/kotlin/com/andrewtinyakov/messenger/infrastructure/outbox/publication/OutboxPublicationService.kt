package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStage
import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStageRecorder
import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.EventId
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimLimits
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimRepository
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxBatchOutcome
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimResult
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxRetentionReason
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStage
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStageOutcome
import com.andrewtinyakov.messenger.shared.retry.ExponentialBackoff
import org.slf4j.LoggerFactory
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionTemplate
import java.time.Clock
import java.time.Duration
import java.time.OffsetDateTime
import java.util.UUID
import java.util.concurrent.CompletableFuture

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
    private val retryBackoff = ExponentialBackoff(
        initial = properties.retryDelay,
        max = properties.maxRetryDelay,
        spread = properties.retryJitter,
    )
    private val roomPublisher = RoomPublisher(outboxEventPublisher, metrics, clock, properties)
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
            startPublication(trigger, idleWait, publications, reservation) ?: run {
                publications.cancel(reservation)
                metrics.batchFinished(sample, OutboxBatchOutcome.EMPTY)
                return OutboxBatch.EMPTY
            }
        }
            .getOrElse { error ->
                publications.cancel(reservation)
                metrics.batchFinished(sample, OutboxBatchOutcome.FAILED)
                throw error
            }
        return OutboxBatch(started.rows, recordWhenPublished(sample, started.published), started.filled)
    }

    private fun startPublication(
        trigger: OutboxClaimTrigger,
        idleWait: Duration,
        publications: RoomPublications,
        reservation: RoomReservation,
    ): ClaimStart? {
        val deadline = workDeadline()
        val claimed = claimRooms(trigger, idleWait, reservation)
        val heads = claimed.sumOf {
            it.anchors.size
        }
        publications.claimed(reservation, heads)
        val rooms = claimed.map(ClaimedRoom::messages)
        if (rooms.isEmpty()) {
            return null
        }
        val prepared = hydrate(rooms)
        return ClaimStart(
            rows = rooms.sumOf(List<OutboxMessage>::size),
            filled = filled(reservation, heads, rooms),
            published = publications.start(reservation, roomTasks(claimed, prepared, deadline)),
        )
    }

    private fun roomTasks(
        claimed: List<ClaimedRoom>,
        prepared: Map<EventId, OutboxMessage>,
        deadline: Long,
    ): List<RoomTask<BatchPublication>> = claimed.map { room ->
        val preparedRows = room.messages.map {
            checkNotNull(prepared[it.id])
        }
        RoomTask(preparedRows.size, room.ordered) {
            publishClaimedRoom(preparedRows, room.attempt, deadline)
        }
    }

    private fun recordWhenPublished(
        sample: Long,
        published: CompletableFuture<List<BatchPublication>>,
    ): CompletableFuture<Int> = published.handle { rooms, error ->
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
    }

    private fun filled(
        reservation: RoomReservation,
        heads: Int,
        rooms: List<List<OutboxMessage>>,
    ): Boolean =
        heads >= reservation.rooms ||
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
        val attempt = ClaimAttempt(++claims, trigger, idleWait, anchorLimit = reservation.rooms)
        val now = OffsetDateTime.now(clock)
        val limits = OutboxClaimLimits(rooms = reservation.rooms, roomRows = properties.roomBatchSize, rows = reservation.rows)
        val rooms = runCatching {
            claimInTransaction(attempt, now, limits)
        }
            .onFailure { error ->
                if (error is Exception) {
                    finishClaim(attempt, OutboxClaimResult.FAILED, emptyList(), emptyList())
                }
            }.getOrThrow()
        val anchors = rooms.flatMap {
            it.anchors
        }
        finishClaim(
            attempt,
            attempt.result(anchors.size),
            anchors,
            rooms.flatMap {
                it.tail
            },
        )
        recordClaimed(rooms, attempt.statementsStartedAt)
        return rooms
    }

    private fun claimInTransaction(
        attempt: ClaimAttempt,
        now: OffsetDateTime,
        limits: OutboxClaimLimits,
    ): List<ClaimedRoom> = observePhase(OutboxStage.CLAIM) {
        try {
            tx.execute {
                attempt.timing.began()
                attempt.statementsStartedAt = OffsetDateTime.now(clock)
                try {
                    claimedRooms(outboxClaimRepository.claim(now, limits, owner, now.plus(properties.lease)))
                } finally {
                    attempt.timing.executed()
                }
            }
        } finally {
            attempt.timing.finished()
        }
    }

    private fun finishClaim(
        attempt: ClaimAttempt,
        result: OutboxClaimResult,
        anchors: List<ClaimedOutboxMessage>,
        tails: List<ClaimedOutboxMessage>,
    ) {
        metrics.claimFinished(attempt.trigger, result)
        attempt.record(result, anchors, tails)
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
        attempt: Int,
        deadline: Long,
    ): BatchPublication {
        val result = observePhase(OutboxStage.PUBLISH, { it.outcome }) {
            roomPublisher.publishRoom(rows = rows, deadline = deadline)
        }
        val resolved = result.resolved
        try {
            if (resolved.isNotEmpty()) {
                completeResolved(result)
            }
        } finally {
            if (result.outcome == OutboxStageOutcome.FAILURE) {
                val done = resolved.toSet()
                releaseForRetry(rows.map(OutboxMessage::id).filterNot(done::contains), attempt)
            }
        }
        return BatchPublication(resolved.size, batchOutcome(result.outcome))
    }

    private fun completeResolved(
        room: RoomPublication,
    ) {
        val ids = room.resolved
        runCatching {
            observePhase(OutboxStage.COMPLETE) {
                completion.complete(ids)
            }
            if (SendStageRecorder.isEnabled) {
                room.published.forEach {
                    SendStageRecorder.record(SendStage.OUTBOX_COMPLETED, eventId = it.value)
                }
            }
        }
            .onFailure { error ->
                if (error is Exception) {
                    metrics.retained(OutboxRetentionReason.COMPLETE_FAILURE, ids.size)
                }
            }.getOrThrow()
    }

    private fun batchOutcome(
        room: OutboxStageOutcome,
    ): OutboxBatchOutcome = when (room) {
        OutboxStageOutcome.FAILURE, OutboxStageOutcome.CANCELLED -> OutboxBatchOutcome.FAILED
        OutboxStageOutcome.SUCCESS, OutboxStageOutcome.DEADLINE -> OutboxBatchOutcome.WORK
    }

    private fun releaseForRetry(
        ids: List<EventId>,
        attempt: Int,
    ) {
        if (ids.isEmpty()) {
            return
        }
        val retryAt = OffsetDateTime.now(clock).plus(retryBackoff.delayAfter(attempt))
        runCatching {
            observePhase(OutboxStage.RELEASE) {
                tx.executeWithoutResult {
                    outboxClaimRepository.release(ids, owner, retryAt)
                }
            }
        }
            .onFailure { error ->
                if (error !is Exception) {
                    throw error
                }
                logger.warn("Outbox events {} stay leased until their lease expires after a failed early release", ids, error)
            }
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
