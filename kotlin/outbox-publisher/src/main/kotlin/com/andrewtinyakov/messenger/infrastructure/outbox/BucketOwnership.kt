package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.OUTBOX_BUCKET_LEASES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.OUTBOX_PUBLISHERS
import org.jooq.DSLContext
import org.jooq.impl.DSL
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.stereotype.Component
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.time.OffsetDateTime
import java.util.UUID

@Component
@ConditionalOnProperty("messenger.buckets.enabled")
class BucketOwnership(
    private val db: DSLContext,
    private val properties: BucketProperties,
    private val subscriptions: BucketSubscriptions,
    private val publisher: OutboxPublisherProperties,
) {
    internal val owner = UUID.randomUUID().toString()

    @Volatile
    private var current = emptyMap<Int, BucketFence>()

    private var nextSweep = OffsetDateTime.MIN

    @Synchronized
    internal fun claimable(
        now: OffsetDateTime,
    ): Map<Int, BucketFence> {
        val live = snapshot(now)
        val notified = subscriptions.drain()
        if (notified.isEmpty() || now >= nextSweep) {
            nextSweep = now.plus(publisher.pollInterval)
            return live
        }
        return live.filterKeys(notified::contains)
    }

    fun snapshot(
        now: OffsetDateTime,
    ): Map<Int, BucketFence> {
        val cutoff = now.plus(properties.refresh).toInstant().toEpochMilli()
        return current.filterValues {
            it.expiresAtMs > cutoff
        }
    }

    fun refresh() {
        val publishers = OUTBOX_PUBLISHERS
        val now = db.select(DSL.currentOffsetDateTime()).fetchSingle().value1()!!
        val expiry = now.plus(properties.lease)
        db.insertInto(publishers).set(publishers.ID, owner).set(publishers.EXPIRES_AT, expiry)
            .onConflict(publishers.ID).doUpdate().set(publishers.EXPIRES_AT, expiry).execute()
        db.deleteFrom(publishers).where(publishers.EXPIRES_AT.lt(now)).execute()
        val live = db.select(publishers.ID).from(publishers).where(publishers.EXPIRES_AT.gt(now))
            .fetch(publishers.ID).filterNotNull().sorted()
        val preferred = preferredBuckets(owner, live)
        current = if (preferred.isEmpty()) {
            emptyMap()
        } else {
            renew(preferred, now, expiry)
        }
        subscriptions.follow(current.keys)
    }

    private fun renew(
        preferred: List<Int>,
        now: OffsetDateTime,
        expiry: OffsetDateTime,
    ): Map<Int, BucketFence> {
        val leases = OUTBOX_BUCKET_LEASES
        val insert = db.insertInto(leases, leases.BUCKET, leases.OWNER, leases.GENERATION, leases.EXPIRES_AT)
        preferred.forEach {
            insert.values(it, owner, 1L, expiry)
        }
        return insert.onConflict(leases.BUCKET).doUpdate()
            .set(leases.OWNER, owner)
            .set(leases.GENERATION, DSL.`when`(leases.EXPIRES_AT.le(now), leases.GENERATION.plus(1L)).otherwise(leases.GENERATION))
            .set(leases.EXPIRES_AT, expiry)
            .where(leases.OWNER.eq(owner).or(leases.EXPIRES_AT.le(now)))
            .returning().fetch()
            .associate {
                it.bucket!! to BucketFence(it.generation!!, it.expiresAt!!.toInstant().toEpochMilli())
            }
    }
}

internal fun preferredBuckets(
    owner: String,
    live: List<String>,
): List<Int> {
    val digest = MessageDigest.getInstance("SHA-256")
    return (0 until OutboxBuckets.COUNT).filter { bucket ->
        live.maxByOrNull { publisher ->
            ByteBuffer.wrap(digest.digest("$bucket:$publisher".toByteArray())).long
        } == owner
    }
}
