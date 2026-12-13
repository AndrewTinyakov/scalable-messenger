package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxBacklog
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowStates
import java.time.OffsetDateTime

internal class MemoryOutbox(
    initial: List<OutboxMessage>,
) : OutboxClaimRepository {
    private val rows = initial.associateByTo(linkedMapOf()) {
        it.id
    }
    private val owners = mutableMapOf<EventId, String>()
    private val retries = mutableMapOf<EventId, OffsetDateTime>()

    @Synchronized
    override fun claim(
        now: OffsetDateTime,
        limits: OutboxClaimLimits,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage> {
        val heads = rows.values.filter { row ->
            val order = row.groupPublicationOrder
            available(row.id, now) && (
                order == null || rows.values.none {
                    it.room == row.room && (
                        it.groupPublicationOrder?.let { value ->
                            value < order
                        } == true
                    )
                }
            )
        }.take(limits.rooms)
        val candidates = heads.mapIndexed { rank, head ->
            val depth = heads.take(rank)
                .count {
                    it.room == head.room
                }
            val tail = if (head.groupPublicationOrder == null) {
                emptyList()
            } else {
                rows.values.filter {
                    it.room == head.room && it.id != head.id
                }
                    .takeWhile {
                        available(it.id, now)
                    }
                    .take(limits.roomRows - 1)
            }
            listOf(Triple(head, depth, rank)) +
                tail.mapIndexed { index, row ->
                    Triple(row, index + 1, rank)
                }
        }.flatten()
        return candidates.filter { (_, depth, _) ->
            depth < limits.roomRows
        }
            .sortedWith(compareBy({ it.second }, { it.third }))
            .take(limits.rows)
            .map { (row, depth, _) ->
                lease(row, owner, depth == 0 || row.groupPublicationOrder == null)
            }
    }

    private fun available(
        id: EventId,
        now: OffsetDateTime,
    ): Boolean = id !in owners && retries[id]?.isBefore(now) != false

    private fun lease(
        row: OutboxMessage,
        owner: String,
        anchor: Boolean,
    ): ClaimedOutboxMessage {
        owners[row.id] = owner
        retries.remove(row.id)
        return ClaimedOutboxMessage(row, attempt = 1, previousLeaseUntil = null, anchor = anchor)
    }

    @Synchronized
    override fun complete(
        ids: Collection<EventId>,
        owner: String,
    ) {
        ids.forEach { id ->
            check(owners[id] == owner)
            rows.remove(id)
            owners.remove(id)
        }
    }

    @Synchronized
    override fun release(
        ids: Collection<EventId>,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): Int = ids.count { id ->
        (owners[id] == owner).also { owned ->
            if (owned) {
                owners.remove(id)
                retries[id] = leaseUntil
            }
        }
    }

    @Synchronized
    override fun backlog(): OutboxBacklog = OutboxBacklog(
        rows.size.toLong(),
        rows.values.mapNotNull {
            it.createdAt
        }.minOrNull(),
    )

    override fun oldestRowStates(
        now: OffsetDateTime,
        window: Int,
    ): OutboxRowStates =
        throw UnsupportedOperationException("Row states are sampled from PostgreSQL")

    @Synchronized
    fun retries(): Map<EventId, OffsetDateTime> = retries.toMap()

    @Synchronized
    fun remaining(): List<OutboxMessage> = rows.values.toList()
}
