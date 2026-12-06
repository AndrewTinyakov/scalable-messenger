package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.redis.RoomAddress
import jdk.jfr.EventType
import java.time.Duration

object OutboxClaimRecorder {
    private val claimType = probe<EventType?>(null) {
        EventType.getEventType(OutboxClaimEvent::class.java)
    }
    private val rowType = probe<EventType?>(null) {
        EventType.getEventType(OutboxClaimedRowEvent::class.java)
    }

    fun begin(): OutboxClaimEvent? = probe(null) {
        if (claimType?.isEnabled != true) {
            return@probe null
        }
        OutboxClaimEvent()
            .apply {
                begin()
            }
    }

    fun claimed(
        event: OutboxClaimEvent?,
        claimId: Long,
        trigger: OutboxClaimTrigger,
        idleWait: Duration,
        timing: OutboxClaimTiming,
        result: OutboxClaimResult,
        anchorLimit: Int,
        anchors: List<ClaimedOutboxMessage>,
        tails: List<ClaimedOutboxMessage>,
    ) {
        if (event != null) {
            probe(Unit) {
                event.end()
                event.claimId = claimId
                event.trigger = trigger.metricValue
                event.result = result.metricValue
                event.idleWait = idleWait.toNanos()
                event.begin = timing.begin
                event.statements = timing.statements
                event.commit = timing.commit
                event.anchors = anchors.size
                event.anchorLimit = anchorLimit
                event.rows = anchors.size + tails.size
                event.commit()
            }
        }
        if (rowType?.isEnabled != true) {
            return
        }
        probe(Unit) {
            anchors.forEach {
                row(claimId, OutboxClaimRole.ANCHOR, it)
            }
            tails.forEach {
                row(claimId, OutboxClaimRole.TAIL, it)
            }
        }
    }

    private fun row(
        claimId: Long,
        role: OutboxClaimRole,
        claimed: ClaimedOutboxMessage,
    ) {
        val message = claimed.message
        val group = RoomAddress.isGroup(message.room)
        OutboxClaimedRowEvent()
            .apply {
                this.claimId = claimId
                eventId = message.id.value
                this.role = role.value
                groupRoom = if (group) {
                    message.room
                } else {
                    null
                }
                publicationOrder = if (group) {
                    message.groupPublicationOrder ?: 0
                } else {
                    0
                }
                attempt = claimed.attempt
                createdAt = message.createdAt?.toInstant()?.toEpochMilli() ?: 0
                previousLeaseUntil = claimed.previousLeaseUntil?.toInstant()?.toEpochMilli() ?: 0
                commit()
            }
    }

    private inline fun <T> probe(
        fallback: T,
        action: () -> T,
    ): T = runCatching(action)
        .getOrElse { error ->
            when (error) {
                is RuntimeException, is LinkageError -> fallback
                else -> throw error
            }
        }
}
