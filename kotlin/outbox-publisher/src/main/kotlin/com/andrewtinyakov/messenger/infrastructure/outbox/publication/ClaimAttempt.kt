package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimRecorder
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimResult
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTiming
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import java.time.Duration
import java.time.OffsetDateTime

internal class ClaimAttempt(
    private val id: Long,
    val trigger: OutboxClaimTrigger,
    private val idleWait: Duration,
    private val anchorLimit: Int,
) {
    private val event = OutboxClaimRecorder.begin()
    val timing = OutboxClaimTiming()
    lateinit var statementsStartedAt: OffsetDateTime

    fun result(
        anchors: Int,
    ): OutboxClaimResult = when (anchors) {
        0 -> OutboxClaimResult.EMPTY
        in 0 until anchorLimit -> OutboxClaimResult.PARTIAL
        else -> OutboxClaimResult.FULL
    }

    fun record(
        result: OutboxClaimResult,
        anchors: List<ClaimedOutboxMessage>,
        tails: List<ClaimedOutboxMessage>,
    ) = OutboxClaimRecorder.claimed(event, id, trigger, idleWait, timing, result, anchorLimit, anchors, tails)
}
