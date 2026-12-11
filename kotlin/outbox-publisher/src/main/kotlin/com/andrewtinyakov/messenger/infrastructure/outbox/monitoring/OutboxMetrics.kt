package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowState
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowStates
import com.andrewtinyakov.messenger.infrastructure.redis.RoomAddress
import io.micrometer.core.instrument.Counter
import io.micrometer.core.instrument.Gauge
import io.micrometer.core.instrument.MeterRegistry
import io.micrometer.core.instrument.Timer
import org.springframework.stereotype.Component
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

@Component
class OutboxMetrics(
    registry: MeterRegistry,
    private val clock: Clock,
) {
    private val pending = AtomicLong()
    private val oldestCreatedAt = AtomicLong()
    private val sampleHealthy = AtomicLong()
    private val sampleFailures = registry.describedCounter(
        "messenger.outbox.backlog.sample.failures",
        "Failed database samples of the pending outbox backlog.",
    )
    private val claimed = registry.describedCounter("messenger.outbox.claimed", "Outbox events claimed by committed lease transactions.")
    private val published = registry.describedCounter(
        "messenger.outbox.publish",
        "Outbox transport publication attempts by result.",
        "result",
        "success",
    )
    private val publishFailures = registry.describedCounter(
        "messenger.outbox.publish",
        "Outbox transport publication attempts by result.",
        "result",
        "failure",
    )
    private val retained = OutboxRetentionReason.entries.associateWith {
        registry.describedCounter("messenger.outbox.retained", "Outbox events left pending for retry by reason.", "reason", it.metricValue)
    }
    private val discarded = OutboxDiscardReason.entries.associateWith {
        registry.describedCounter(
            "messenger.outbox.discarded",
            "Outbox events removed without publication by reason.",
            "reason",
            it.metricValue,
        )
    }
    private val batches = OutboxBatchOutcome.entries.associateWith {
        Timer.builder("messenger.outbox.batch").description("Duration of an outbox publication batch by outcome.")
            .tag("outcome", it.metricValue).register(registry)
    }
    private val publications = OutboxPublicationOutcome.entries.associateWith {
        registry.histogram(
            "messenger.outbox.publication",
            "Duration of an outbox transport publication attempt.",
            "outcome",
            it.metricValue,
        )
    }
    private val stages = OutboxStage.entries.flatMap { stage ->
        val outcomes = when (stage) {
            OutboxStage.PUBLISH -> OutboxStageOutcome.entries
            else -> listOf(OutboxStageOutcome.SUCCESS, OutboxStageOutcome.FAILURE)
        }
        outcomes.map { outcome ->
            (stage to outcome) to registry.histogram(
                "messenger.outbox.stage",
                "Duration of an outbox publication stage by outcome.",
                "phase",
                stage.metricValue,
                "outcome",
                outcome.metricValue,
            )
        }
    }.toMap()
    private val publicationAges = OutboxRoomKind.entries.associateWith {
        Timer.builder("messenger.outbox.publication.age").description("Age of an outbox event before a transport publication attempt.")
            .tag("room_kind", it.metricValue).serviceLevelObjectives(*PUBLICATION_AGE_BUCKETS).register(registry)
    }
    private val invalidAges = OutboxRoomKind.entries.flatMap { room ->
        OutboxInvalidAge.entries.map { reason ->
            (room to reason) to registry.describedCounter(
                "messenger.outbox.publication.age.invalid",
                "Outbox publication attempts without a valid creation timestamp.",
                "room_kind",
                room.metricValue,
                "reason",
                reason.metricValue,
            )
        }
    }.toMap()

    private val claims = OutboxClaimTrigger.entries.flatMap { trigger ->
        OutboxClaimResult.entries.map { result ->
            (trigger to result) to registry.describedCounter(
                "messenger.outbox.claims",
                "Outbox claim transactions by what started them and whether they filled their anchor limit.",
                "trigger",
                trigger.metricValue,
                "result",
                result.metricValue,
            )
        }
    }.toMap()
    private val claimWaits = OutboxRoomKind.entries.flatMap { room ->
        OutboxClaimWaitBasis.entries.map { basis ->
            (room to basis) to Timer.builder("messenger.outbox.claim.wait")
                .description("Time from a claimed outbox event's eligibility basis to the start of the claim statements.")
                .tags("room_kind", room.metricValue, "basis", basis.metricValue)
                .serviceLevelObjectives(*PUBLICATION_AGE_BUCKETS).register(registry)
        }
    }.toMap()
    private val invalidClaimWaits = OutboxRoomKind.entries.flatMap { room ->
        OutboxClaimWaitBasis.entries.map { basis ->
            (room to basis) to registry.describedCounter(
                "messenger.outbox.claim.wait.invalid",
                "Claimed outbox events whose eligibility basis was missing or later than the claim start.",
                "room_kind",
                room.metricValue,
                "basis",
                basis.metricValue,
            )
        }
    }.toMap()
    private val stateRows = OutboxRowState.entries.associateWith {
        AtomicLong()
    }
    private val stateOldestCreatedAt = OutboxRowState.entries.associateWith {
        AtomicLong()
    }
    private val stateTruncated = AtomicLong()
    private val stateSampleFailures = registry.describedCounter(
        "messenger.outbox.backlog.state.sample.failures",
        "Failed database samples of pending outbox claim states.",
    )

    init {
        OutboxRowState.entries.forEach { state ->
            Gauge.builder("messenger.outbox.backlog.state.rows", stateRows.getValue(state), AtomicLong::toDouble)
                .description("Pending outbox events by claim state among the oldest pending events at the last successful sample.")
                .tag("state", state.metricValue).register(registry)
            Gauge.builder("messenger.outbox.backlog.state.oldest.age.seconds", stateOldestCreatedAt.getValue(state)) {
                it.ageSeconds()
            }
                .description("Current age since creation of the oldest sampled pending outbox event in each claim state.")
                .tag("state", state.metricValue).baseUnit("seconds").register(registry)
        }
        Gauge.builder("messenger.outbox.backlog.state.truncated", stateTruncated, AtomicLong::toDouble)
            .description("Whether the last claim state sample filled its window, so newer pending events may be unclassified.")
            .register(registry)
        Gauge.builder("messenger.outbox.pending", pending, AtomicLong::toDouble)
            .description("Pending outbox events at the last successful database sample.").register(registry)
        Gauge.builder("messenger.outbox.oldest.age.seconds", oldestCreatedAt) {
            it.ageSeconds()
        }.description("Current age of the oldest event from the last successful outbox backlog sample.")
            .baseUnit("seconds").register(registry)
        Gauge.builder("messenger.outbox.backlog.sample.healthy", sampleHealthy, AtomicLong::toDouble)
            .description("Whether the most recent outbox backlog sample succeeded.").register(registry)
    }

    fun backlogSampled(
        count: Long,
        oldest: OffsetDateTime?,
    ) {
        pending.set(count)
        oldestCreatedAt.set(oldest?.toEpochSecond() ?: 0L)
        sampleHealthy.set(1)
    }

    fun rowStatesSampled(
        states: OutboxRowStates,
    ) {
        OutboxRowState.entries.forEach { state ->
            stateRows.getValue(state).set(states.rows[state] ?: 0L)
            stateOldestCreatedAt.getValue(state).set(states.oldestCreatedAt[state]?.toEpochSecond() ?: 0L)
        }
        stateTruncated.set(
            if (states.truncated) {
                1
            } else {
                0
            },
        )
    }

    fun rowStatesSampleFailed() {
        recordSafely {
            stateSampleFailures.increment()
        }
    }

    fun backlogSampleFailed() {
        sampleHealthy.set(0)
        recordSafely {
            sampleFailures.increment()
        }
    }

    fun claimed(
        count: Int,
    ) = claimed.increment(count.toDouble())

    fun claimFinished(
        trigger: OutboxClaimTrigger,
        result: OutboxClaimResult,
    ) {
        recordSafely {
            claims.getValue(trigger to result).increment()
        }
    }

    fun claimWaited(
        row: ClaimedOutboxMessage,
        statementsStartedAt: OffsetDateTime,
    ) {
        recordSafely {
            val room = if (RoomAddress.isGroup(row.message.room)) {
                OutboxRoomKind.GROUP
            } else {
                OutboxRoomKind.USER
            }
            val retry = row.attempt > 1 && row.previousLeaseUntil != null
            val basis = if (retry) {
                OutboxClaimWaitBasis.LEASE_EXPIRY
            } else {
                OutboxClaimWaitBasis.CREATED
            }
            val wait = (
                if (retry) {
                    row.previousLeaseUntil
                } else {
                    row.message.createdAt
                }
            )?.let {
                Duration.between(it, statementsStartedAt)
            }
            if (wait == null || wait.isNegative) {
                invalidClaimWaits.getValue(room to basis).increment()
            } else {
                claimWaits.getValue(room to basis).record(wait)
            }
        }
    }

    fun retained(
        reason: OutboxRetentionReason,
        count: Int,
    ) = retained.getValue(reason).increment(count.toDouble())

    fun discarded(
        reason: OutboxDiscardReason,
    ) = discarded.getValue(reason).increment()

    fun started(): Long = System.nanoTime()

    fun batchFinished(
        started: Long,
        outcome: OutboxBatchOutcome,
    ) = batches.getValue(outcome).recordSince(started)

    fun stageFinished(
        started: Long,
        stage: OutboxStage,
        outcome: OutboxStageOutcome,
    ) = stages.getValue(
        stage to outcome,
    ).recordSince(started)

    fun published() = published.increment()

    fun publishFailed() = publishFailures.increment()

    fun publicationFinished(
        started: Long,
        outcome: OutboxPublicationOutcome,
    ) = publications.getValue(outcome).recordSince(started)

    fun publicationAttempted(
        row: OutboxMessage,
        now: OffsetDateTime,
    ) {
        recordSafely {
            val room = if (RoomAddress.isGroup(row.room)) {
                OutboxRoomKind.GROUP
            } else {
                OutboxRoomKind.USER
            }
            val age = row.createdAt?.let {
                Duration.between(it, now)
            }
            if (age == null || age.isNegative) {
                invalidAges.getValue(
                    room to if (age == null) {
                        OutboxInvalidAge.MISSING
                    } else {
                        OutboxInvalidAge.FUTURE
                    },
                ).increment()
            } else {
                publicationAges.getValue(room).record(age)
            }
        }
    }

    private inline fun recordSafely(
        action: () -> Unit,
    ) {
        runCatching(action)
            .onFailure { error ->
                if (error !is RuntimeException) {
                    throw error
                }
            }
    }

    private fun AtomicLong.ageSeconds(): Double {
        val oldest = get()
        return if (oldest == 0L) {
            0.0
        } else {
            (Instant.now(clock).epochSecond - oldest).coerceAtLeast(0).toDouble()
        }
    }

    private fun Timer.recordSince(
        started: Long,
    ) = record(System.nanoTime() - started, TimeUnit.NANOSECONDS)

    private companion object {
        val PUBLICATION_AGE_BUCKETS = longArrayOf(1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000)
            .map(Duration::ofMillis).toTypedArray()

        fun MeterRegistry.describedCounter(
            name: String,
            description: String,
            vararg tags: String,
        ): Counter =
            Counter.builder(name).description(description).tags(*tags).register(this)

        fun MeterRegistry.histogram(
            name: String,
            description: String,
            vararg tags: String,
        ): Timer =
            Timer.builder(name).description(description).tags(*tags)
                .publishPercentileHistogram().minimumExpectedValue(Duration.ofMillis(1))
                .maximumExpectedValue(Duration.ofMinutes(2)).register(this)
    }
}
