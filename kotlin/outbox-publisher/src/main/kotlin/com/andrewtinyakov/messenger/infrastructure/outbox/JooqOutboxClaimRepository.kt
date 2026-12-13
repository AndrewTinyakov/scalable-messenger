package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSENGER_OUTBOX_EVENTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.OUTBOX_BUCKET_LEASES
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.RoomKind
import com.andrewtinyakov.messenger.infrastructure.database.postgresFunction
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxBacklog
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowState
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowStates
import org.jooq.CommonTableExpression
import org.jooq.Condition
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.Table
import org.jooq.impl.DSL
import org.jooq.impl.SQLDataType
import org.springframework.stereotype.Repository
import java.time.OffsetDateTime

@Repository
class JooqOutboxClaimRepository(
    private val db: DSLContext,
    private val ownership: BucketOwnership? = null,
) : OutboxClaimRepository {
    override fun claim(
        now: OffsetDateTime,
        limits: OutboxClaimLimits,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): List<ClaimedOutboxMessage> {
        val events = MESSENGER_OUTBOX_EVENTS
        val fences = ownership?.claimable(now)
        if (fences != null && fences.isEmpty()) {
            return emptyList()
        }
        val heads = claimableHeads(now, limits.rooms, fences)
        val ranked = rankedHeads(heads)
        val candidates = claimCandidates(ranked, groupTails(ranked, now, limits.roomRows), limits.roomRows)
        val picked = pickedInClaimOrder(candidates)
        val previousLeaseUntil = picked.field(PREVIOUS_LEASE_UNTIL)!!
        val anchor = picked.field(ANCHOR)!!
        return db.with(heads, ranked, candidates, picked)
            .update(events)
            .set(events.LEASE_OWNER, owner)
            .set(events.LEASE_UNTIL, leaseUntil)
            .set(events.ATTEMPTS, events.ATTEMPTS.plus(1))
            .from(picked)
            .where(
                events.ID.eq(picked.field(events.ID)!!),
                picked.field(POSITION)!!.le(limits.rows.toLong()),
                available(events.LEASE_UNTIL, now),
            )
            .returningResult(
                events.ID,
                events.ROOM,
                events.PAYLOAD,
                events.BUCKET,
                events.CREATED_AT,
                events.PUBLICATION_ORDER,
                events.ROOM_KIND,
                events.ATTEMPTS,
                previousLeaseUntil,
                anchor,
            )
            .fetch {
                it.toModel(previousLeaseUntil, anchor, fences?.getValue(it.get(events.BUCKET)!!))
            }
            .let(::inClaimOrder)
    }

    private fun claimableHeads(
        now: OffsetDateTime,
        rooms: Int,
        fences: Map<Int, BucketFence>?,
    ): CommonTableExpression<*> {
        val events = MESSENGER_OUTBOX_EVENTS
        return DSL.name("heads").asMaterialized(
            db.select(events.ID, events.ROOM, events.ROOM_KIND, events.PUBLICATION_ORDER, events.CREATED_AT, PREVIOUS_LEASE_UNTIL)
                .from(events)
                .where(
                    events.PUBLISHED_AT.isNull,
                    fences?.let(::liveBuckets) ?: DSL.noCondition(),
                    available(events.LEASE_UNTIL, now),
                    events.ROOM_KIND.eq(RoomKind.USER).or(nextGroupEvent(events.ROOM, events.PUBLICATION_ORDER)),
                ).orderBy(events.CREATED_AT, events.ID)
                .limit(rooms)
                .forUpdate()
                .skipLocked(),
        )
    }

    private fun liveBuckets(
        fences: Map<Int, BucketFence>,
    ): Condition {
        val leases = OUTBOX_BUCKET_LEASES
        val bucket = MESSENGER_OUTBOX_EVENTS.BUCKET
        val currentGeneration = DSL.field(
            db.select(leases.GENERATION).from(leases).where(
                leases.BUCKET.eq(bucket),
                leases.OWNER.eq(requireNotNull(ownership).owner),
                leases.EXPIRES_AT.gt(postgresFunction("statement_timestamp", SQLDataType.TIMESTAMPWITHTIMEZONE)),
            ),
        )
        if (fences.size == 1) {
            val (id, fence) = fences.entries.single()
            return bucket.eq(id).and(currentGeneration.eq(fence.generation))
        }
        val generations = fences.keys.groupBy {
            fences.getValue(it).generation
        }
        return DSL.or(
            generations.map { (generation, buckets) ->
                bucket.eq(DSL.any(DSL.`val`(buckets.toTypedArray()))).and(currentGeneration.eq(generation))
            },
        )
    }

    private fun rankedHeads(
        heads: CommonTableExpression<*>,
    ): CommonTableExpression<*> {
        val events = MESSENGER_OUTBOX_EVENTS
        val headId = heads.field(events.ID)!!
        return DSL.name("ranked").`as`(
            db.select(
                headId,
                heads.field(events.ROOM)!!,
                heads.field(events.ROOM_KIND)!!,
                heads.field(events.PUBLICATION_ORDER)!!,
                heads.field(PREVIOUS_LEASE_UNTIL)!!,
                DSL.rowNumber().over().orderBy(heads.field(events.CREATED_AT)!!, headId).`as`(HEAD_RANK),
                DSL.count().over().partitionBy(heads.field(events.ROOM)!!).`as`(ROOM_HEADS),
                DSL.rowNumber().over().partitionBy(heads.field(events.ROOM)!!).orderBy(heads.field(events.CREATED_AT)!!, headId)
                    .minus(1)
                    .`as`(DEPTH),
            ).from(heads),
        )
    }

    private fun groupTails(
        ranked: CommonTableExpression<*>,
        now: OffsetDateTime,
        roomRows: Int,
    ): Table<*> {
        val events = MESSENGER_OUTBOX_EVENTS
        val following = DSL.select(TAIL.ID, TAIL.LEASE_UNTIL, TAIL.PUBLICATION_ORDER)
            .from(TAIL)
            .where(
                ranked.field(events.ROOM_KIND)!!.eq(RoomKind.GROUP),
                ranked.field(events.PUBLICATION_ORDER)!!.gt(UNORDERED_GROUP_HINT),
                TAIL.ROOM.eq(ranked.field(events.ROOM)!!),
                TAIL.PUBLISHED_AT.isNull,
                TAIL.PUBLICATION_ORDER.gt(ranked.field(events.PUBLICATION_ORDER)!!),
            ).orderBy(TAIL.PUBLICATION_ORDER)
            .limit(roomRows - 1)
            .asTable("following")
        val followingLease = following.field(TAIL.LEASE_UNTIL)!!
        val followingOrder = following.field(TAIL.PUBLICATION_ORDER)!!
        val prefix = DSL.select(
            following.field(TAIL.ID)!!,
            followingLease.`as`(PREVIOUS_LEASE_UNTIL),
            DSL.rowNumber().over().orderBy(followingOrder).`as`(DEPTH),
            DSL.boolOr(followingLease.isNotNull.and(followingLease.ge(now))).over().orderBy(followingOrder).`as`(BLOCKED),
        ).from(following)
            .asTable("prefix")
        return DSL.lateral(
            DSL.select(prefix.field(TAIL.ID)!!, prefix.field(PREVIOUS_LEASE_UNTIL)!!, prefix.field(DEPTH)!!)
                .from(prefix)
                .where(prefix.field(BLOCKED)!!.isFalse),
        ).`as`("tail_rows")
    }

    private fun claimCandidates(
        ranked: CommonTableExpression<*>,
        tails: Table<*>,
        roomRows: Int,
    ): CommonTableExpression<*> {
        val rank = ranked.field(HEAD_RANK)!!
        val tailDepth = tails.field(DEPTH)!!.plus(ranked.field(ROOM_HEADS)!!).minus(1L)
        return DSL.name("candidates").`as`(
            db.select(
                ranked.field(MESSENGER_OUTBOX_EVENTS.ID)!!,
                ranked.field(PREVIOUS_LEASE_UNTIL)!!,
                rank,
                ranked.field(DEPTH)!!,
                DSL.inline(true).`as`(ANCHOR),
            ).from(ranked)
                .where(ranked.field(DEPTH)!!.lt(roomRows.toLong()))
                .unionAll(
                    db.select(
                        tails.field(TAIL.ID)!!,
                        tails.field(PREVIOUS_LEASE_UNTIL)!!,
                        rank,
                        tailDepth,
                        DSL.inline(false),
                    ).from(ranked)
                        .crossJoin(tails)
                        .where(tailDepth.lt(roomRows.toLong())),
                ),
        )
    }

    private fun pickedInClaimOrder(
        candidates: CommonTableExpression<*>,
    ): CommonTableExpression<*> = DSL.name("picked").`as`(
        db.select(
            candidates.field(MESSENGER_OUTBOX_EVENTS.ID)!!,
            candidates.field(PREVIOUS_LEASE_UNTIL)!!,
            candidates.field(ANCHOR)!!,
            DSL.rowNumber().over().orderBy(candidates.field(DEPTH)!!, candidates.field(HEAD_RANK)!!).`as`(POSITION),
        ).from(candidates),
    )

    private fun inClaimOrder(
        rows: List<ClaimedOutboxMessage>,
    ): List<ClaimedOutboxMessage> {
        val (anchors, tails) = rows.partition(ClaimedOutboxMessage::anchor)
        return anchors.sortedWith(compareBy({ it.message.createdAt }, { it.message.id.value })) +
            tails.sortedBy {
                it.message.groupPublicationOrder
            }
    }

    private fun available(
        leaseUntil: Field<OffsetDateTime?>,
        now: OffsetDateTime,
    ): Condition = leaseUntil.isNull.or(leaseUntil.lt(now))

    private fun nextGroupEvent(
        room: Field<String?>,
        publicationOrder: Field<Long?>,
    ): Condition {
        val earlier = MESSENGER_OUTBOX_EVENTS.`as`("earlier")
        return DSL.notExists(
            DSL.selectOne().from(earlier).where(
                earlier.ROOM.eq(room),
                earlier.PUBLICATION_ORDER.gt(UNORDERED_GROUP_HINT),
                earlier.PUBLICATION_ORDER.lt(publicationOrder),
                earlier.PUBLISHED_AT.isNull,
            ),
        )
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

    override fun release(
        ids: Collection<EventId>,
        owner: String,
        leaseUntil: OffsetDateTime,
    ): Int {
        if (ids.isEmpty()) {
            return 0
        }
        return db.update(MESSENGER_OUTBOX_EVENTS)
            .set(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL, leaseUntil)
            .where(
                MESSENGER_OUTBOX_EVENTS.ID.`in`(ids.map(EventId::value)),
                MESSENGER_OUTBOX_EVENTS.LEASE_OWNER.eq(owner),
                MESSENGER_OUTBOX_EVENTS.PUBLISHED_AT.isNull,
                MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL.gt(leaseUntil),
            ).execute()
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
        val HEAD_RANK: Field<Long> = DSL.field(DSL.name("head_rank"), SQLDataType.BIGINT.notNull())
        val ROOM_HEADS: Field<Int> = DSL.field(DSL.name("room_heads"), SQLDataType.INTEGER.notNull())
        val DEPTH: Field<Long> = DSL.field(DSL.name("depth"), SQLDataType.BIGINT.notNull())
        val BLOCKED: Field<Boolean> = DSL.field(DSL.name("blocked"), SQLDataType.BOOLEAN.notNull())
        val ANCHOR: Field<Boolean?> = DSL.field(DSL.name("anchor"), SQLDataType.BOOLEAN)
        val POSITION: Field<Long?> = DSL.field(DSL.name("position"), SQLDataType.BIGINT)
        val TAIL = MESSENGER_OUTBOX_EVENTS.`as`("tail")
    }
}

private fun Record.toModel(
    previousLeaseUntil: Field<OffsetDateTime?>,
    anchor: Field<Boolean?>,
    fence: BucketFence?,
): ClaimedOutboxMessage {
    val roomKind = get(MESSENGER_OUTBOX_EVENTS.ROOM_KIND)
    return ClaimedOutboxMessage(
        message = OutboxMessage(
            id = EventId(get(MESSENGER_OUTBOX_EVENTS.ID)!!),
            room = get(MESSENGER_OUTBOX_EVENTS.ROOM)!!,
            payload = get(MESSENGER_OUTBOX_EVENTS.PAYLOAD)!!.data(),
            groupPublicationOrder = if (roomKind == RoomKind.GROUP) {
                get(MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER)
                    ?.takeIf {
                        it > UNORDERED_GROUP_HINT
                    }
            } else {
                null
            },
            createdAt = get(MESSENGER_OUTBOX_EVENTS.CREATED_AT),
            bucket = get(MESSENGER_OUTBOX_EVENTS.BUCKET)!!,
            fence = fence,
        ),
        attempt = get(MESSENGER_OUTBOX_EVENTS.ATTEMPTS)!!,
        previousLeaseUntil = get(previousLeaseUntil),
        anchor = get(anchor)!!,
    )
}
