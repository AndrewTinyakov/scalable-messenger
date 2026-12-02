package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxBacklog
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowState
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowStates
import java.time.OffsetDateTime

internal class MemoryOutbox(
    initial: List<OutboxMessage>,
) : OutboxClaimRepository {
    private val rows = initial.associateByTo(linkedMapOf()) { it.id }
    private val owners = mutableMapOf<EventId, String>()
    private val attempts = mutableMapOf<EventId, Int>()

    @Synchronized
    override fun claim(now: OffsetDateTime, limit: Int, owner: String, leaseUntil: OffsetDateTime): List<ClaimedOutboxMessage> =
        rows.values.filter { row ->
            val order = row.groupPublicationOrder
            row.id !in owners && (
                order == null || rows.values.none {
                    it.room == row.room && (it.groupPublicationOrder?.let { value -> value < order } == true)
                }
            )
        }.take(limit).map { lease(it, owner) }

    @Synchronized
    override fun claimGroupTail(
        anchor: OutboxMessage,
        now: OffsetDateTime,
        limit: Int,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage> {
        val head = rows.values.firstOrNull { it.room == anchor.room }
        if (head?.id != anchor.id || owners[anchor.id] != owner) return emptyList()
        return rows.values.filter { it.room == anchor.room && it.id !in owners }
            .take(limit).map { lease(it, owner) }
    }

    private fun lease(row: OutboxMessage, owner: String): ClaimedOutboxMessage {
        owners[row.id] = owner
        val attempt = attempts.merge(row.id, 1, Int::plus)!!
        return ClaimedOutboxMessage(row, attempt, previousLeaseUntil = null)
    }

    @Synchronized
    override fun complete(ids: Collection<EventId>, owner: String) {
        ids.forEach { id ->
            check(owners[id] == owner)
            rows.remove(id)
            owners.remove(id)
        }
    }

    @Synchronized
    override fun backlog(): OutboxBacklog = OutboxBacklog(rows.size.toLong(), rows.values.mapNotNull { it.createdAt }.minOrNull())

    @Synchronized
    override fun oldestRowStates(now: OffsetDateTime, window: Int): OutboxRowStates {
        val states = rows.values.take(window).groupingBy { row ->
            val order = row.groupPublicationOrder
            when {
                row.id in owners -> OutboxRowState.LEASED

                order != null && rows.values.any {
                    it.room == row.room && (it.groupPublicationOrder ?: order) < order
                } -> OutboxRowState.BLOCKED

                else -> OutboxRowState.CLAIMABLE
            }
        }.eachCount()
        return OutboxRowStates(states.mapValues { it.value.toLong() }, emptyMap(), window)
    }

    @Synchronized
    fun remaining(): List<OutboxMessage> = rows.values.toList()
}
