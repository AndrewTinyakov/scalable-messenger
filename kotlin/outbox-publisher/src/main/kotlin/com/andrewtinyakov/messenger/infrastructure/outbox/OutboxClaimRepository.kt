package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxBacklog
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowStates
import java.time.OffsetDateTime

interface OutboxClaimRepository {
    fun claim(
        now: OffsetDateTime,
        limit: Int,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage>

    fun claimGroupTail(
        anchor: OutboxMessage,
        now: OffsetDateTime,
        limit: Int,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage>

    fun complete(
        ids: Collection<EventId>,
        owner: String,
    )

    fun backlog(): OutboxBacklog

    fun oldestRowStates(
        now: OffsetDateTime,
        window: Int,
    ): OutboxRowStates
}
