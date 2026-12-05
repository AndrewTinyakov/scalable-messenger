package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSENGER_OUTBOX_EVENTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.RoomKind
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxBacklog
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowState
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowStates
import org.jooq.CommonTableExpression
import org.jooq.Condition
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.Record2
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository
import java.time.OffsetDateTime

@Repository
class JooqOutboxClaimRepository(
    private val db: DSLContext,
) : OutboxClaimRepository {
    override fun claim(
        now: OffsetDateTime,
        limit: Int,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage> {
        val picked = DSL.name("picked").`as`(
            db.select(MESSENGER_OUTBOX_EVENTS.ID, PREVIOUS_LEASE_UNTIL).from(MESSENGER_OUTBOX_EVENTS)
                .where(
                    MESSENGER_OUTBOX_EVENTS.PUBLISHED_AT.isNull,
                    MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL.isNull.or(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL.lt(now)),
                    MESSENGER_OUTBOX_EVENTS.ROOM_KIND.eq(RoomKind.USER).or(
                        nextGroupEvent(MESSENGER_OUTBOX_EVENTS.ROOM, MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER),
                    ),
                ).orderBy(MESSENGER_OUTBOX_EVENTS.CREATED_AT, MESSENGER_OUTBOX_EVENTS.ID)
                .limit(limit)
                .forUpdate()
                .skipLocked(),
        )
        return lease(picked, owner, leaseUntil).sortedWith(compareBy({ it.message.createdAt }, { it.message.id.value }))
    }

    override fun claimGroupTail(
        anchor: OutboxMessage,
        now: OffsetDateTime,
        limit: Int,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage> {
        if (limit <= 0 || anchor.groupPublicationOrder == null) {
            return emptyList()
        }
        val head = db.selectFrom(MESSENGER_OUTBOX_EVENTS)
            .where(MESSENGER_OUTBOX_EVENTS.ROOM.eq(anchor.room), MESSENGER_OUTBOX_EVENTS.PUBLISHED_AT.isNull)
            .orderBy(MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER)
            .limit(1).forUpdate().skipLocked().fetchOne() ?: return emptyList()
        if (head.id != anchor.id.value || head.roomKind != RoomKind.GROUP || head.leaseOwner != owner ||
            head.leaseUntil == null || !head.leaseUntil!!.isAfter(now) || !leaseUntil.isAfter(now)
        ) {
            return emptyList()
        }
        val earlier = MESSENGER_OUTBOX_EVENTS.`as`("earlier")
        val unavailableEarlier = DSL.exists(
            DSL.selectOne().from(earlier).where(
                earlier.ROOM.eq(anchor.room),
                earlier.PUBLISHED_AT.isNull,
                earlier.PUBLICATION_ORDER.gt(head.publicationOrder),
                earlier.PUBLICATION_ORDER.lt(MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER),
                earlier.LEASE_UNTIL.ge(now),
            ),
        )
        val picked = DSL.name("picked").`as`(
            db.select(MESSENGER_OUTBOX_EVENTS.ID, PREVIOUS_LEASE_UNTIL).from(MESSENGER_OUTBOX_EVENTS)
                .where(
                    MESSENGER_OUTBOX_EVENTS.ROOM.eq(anchor.room),
                    MESSENGER_OUTBOX_EVENTS.PUBLISHED_AT.isNull,
                    MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER.gt(head.publicationOrder),
                    MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL.isNull.or(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL.lt(now)),
                    unavailableEarlier.not(),
                ).orderBy(MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER).limit(limit).forUpdate(),
        )
        return lease(picked, owner, minOf(leaseUntil, head.leaseUntil!!))
            .sortedBy {
                it.message.groupPublicationOrder
            }
    }

    private fun nextGroupEvent(
        room: Field<String?>,
        publicationOrder: Field<Long?>,
    ): Condition {
        val earlier = MESSENGER_OUTBOX_EVENTS.`as`("earlier")
        return DSL.notExists(
            DSL.selectOne().from(earlier).where(
                earlier.ROOM.eq(room),
                earlier.PUBLICATION_ORDER.lt(publicationOrder),
                earlier.PUBLISHED_AT.isNull,
            ),
        )
    }

    private fun lease(
        picked: CommonTableExpression<Record2<String?, OffsetDateTime?>>,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage> {
        val previousLeaseUntil = picked.field(PREVIOUS_LEASE_UNTIL)!!
        return db.with(picked).update(MESSENGER_OUTBOX_EVENTS)
            .set(MESSENGER_OUTBOX_EVENTS.LEASE_OWNER, owner)
            .set(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL, leaseUntil)
            .set(MESSENGER_OUTBOX_EVENTS.ATTEMPTS, MESSENGER_OUTBOX_EVENTS.ATTEMPTS.plus(1))
            .from(picked)
            .where(MESSENGER_OUTBOX_EVENTS.ID.eq(picked.field(MESSENGER_OUTBOX_EVENTS.ID)!!))
            .returningResult(
                MESSENGER_OUTBOX_EVENTS.ID,
                MESSENGER_OUTBOX_EVENTS.ROOM,
                MESSENGER_OUTBOX_EVENTS.PAYLOAD,
                MESSENGER_OUTBOX_EVENTS.CREATED_AT,
                MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER,
                MESSENGER_OUTBOX_EVENTS.ROOM_KIND,
                MESSENGER_OUTBOX_EVENTS.ATTEMPTS,
                previousLeaseUntil,
            )
            .fetch {
                it.toModel(previousLeaseUntil)
            }
    }

    override fun complete(
        ids: Collection<EventId>,
        owner: String,
    ) {
        if (ids.isEmpty()) {
            return
        }
        val updated = db.deleteFrom(MESSENGER_OUTBOX_EVENTS)
            .where(
                MESSENGER_OUTBOX_EVENTS.ID.`in`(ids.map(EventId::value)),
                MESSENGER_OUTBOX_EVENTS.LEASE_OWNER.eq(owner),
                MESSENGER_OUTBOX_EVENTS.PUBLISHED_AT.isNull,
            ).execute()
        check(updated == ids.size) {
            "Expected to complete ${ids.size} outbox events, completed $updated"
        }
    }

    override fun backlog(): OutboxBacklog {
        val pending = DSL.count()
        val oldestCreatedAt = DSL.min(MESSENGER_OUTBOX_EVENTS.CREATED_AT)
        return db.select(pending, oldestCreatedAt)
            .from(MESSENGER_OUTBOX_EVENTS)
            .where(MESSENGER_OUTBOX_EVENTS.PUBLISHED_AT.isNull)
            .fetchSingle().toModel(pending, oldestCreatedAt)
    }

    override fun oldestRowStates(
        now: OffsetDateTime,
        window: Int,
    ): OutboxRowStates {
        val oldest = db.select(
            MESSENGER_OUTBOX_EVENTS.ROOM,
            MESSENGER_OUTBOX_EVENTS.ROOM_KIND,
            MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER,
            MESSENGER_OUTBOX_EVENTS.CREATED_AT,
            MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL,
        ).from(MESSENGER_OUTBOX_EVENTS)
            .where(MESSENGER_OUTBOX_EVENTS.PUBLISHED_AT.isNull)
            .orderBy(MESSENGER_OUTBOX_EVENTS.CREATED_AT, MESSENGER_OUTBOX_EVENTS.ID)
            .limit(window)
            .asTable("oldest")
        val state = DSL.`when`(oldest.field(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL)!!.ge(now), DSL.inline(OutboxRowState.LEASED.name))
            .`when`(
                oldest.field(MESSENGER_OUTBOX_EVENTS.ROOM_KIND)!!.eq(RoomKind.USER).or(
                    nextGroupEvent(oldest.field(MESSENGER_OUTBOX_EVENTS.ROOM)!!, oldest.field(MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER)!!),
                ),
                DSL.inline(OutboxRowState.CLAIMABLE.name),
            ).otherwise(DSL.inline(OutboxRowState.BLOCKED.name))
            .`as`("state")
        val count = DSL.count()
        val oldestCreatedAt = DSL.min(oldest.field(MESSENGER_OUTBOX_EVENTS.CREATED_AT))
        val rows = db.select(state, count, oldestCreatedAt)
            .from(oldest)
            .groupBy(state)
            .fetch()
        return OutboxRowStates(
            rows = rows.associate {
                OutboxRowState.valueOf(it.get(state)!!) to it.get(count).toLong()
            },
            oldestCreatedAt = rows.mapNotNull { row ->
                row.get(oldestCreatedAt)
                    ?.let {
                        OutboxRowState.valueOf(row.get(state)!!) to it
                    }
            }.toMap(),
            window = window,
        )
    }

    private fun Record.toModel(
        pending: Field<Int>,
        oldestCreatedAt: Field<OffsetDateTime>,
    ): OutboxBacklog = OutboxBacklog(pending = get(pending).toLong(), oldestCreatedAt = get(oldestCreatedAt))

    private companion object {
        val PREVIOUS_LEASE_UNTIL: Field<OffsetDateTime?> = MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL.`as`("previous_lease_until")
    }
}

private fun Record.toModel(
    previousLeaseUntil: Field<OffsetDateTime?>,
): ClaimedOutboxMessage {
    val roomKind = get(MESSENGER_OUTBOX_EVENTS.ROOM_KIND)
    return ClaimedOutboxMessage(
        message = OutboxMessage(
            id = EventId(get(MESSENGER_OUTBOX_EVENTS.ID)!!),
            room = get(MESSENGER_OUTBOX_EVENTS.ROOM)!!,
            payload = get(MESSENGER_OUTBOX_EVENTS.PAYLOAD)!!.data(),
            groupPublicationOrder = if (roomKind == RoomKind.GROUP) {
                get(MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER)
            } else {
                null
            },
            createdAt = get(MESSENGER_OUTBOX_EVENTS.CREATED_AT),
        ),
        attempt = get(MESSENGER_OUTBOX_EVENTS.ATTEMPTS)!!,
        previousLeaseUntil = get(previousLeaseUntil),
    )
}
