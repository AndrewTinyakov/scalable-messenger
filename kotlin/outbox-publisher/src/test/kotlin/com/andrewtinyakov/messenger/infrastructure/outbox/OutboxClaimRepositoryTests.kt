package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.MessengerOutboxPublisherApplication
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSENGER_OUTBOX_EVENTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.OUTBOX_BUCKET_LEASES
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowState
import com.andrewtinyakov.messenger.infrastructure.outbox.publication.OutboxPublicationWorker
import com.andrewtinyakov.messenger.shared.id.newId
import io.lettuce.core.KillArgs
import io.lettuce.core.RedisClient
import org.jooq.DSLContext
import org.jooq.ExecuteContext
import org.jooq.ExecuteListener
import org.jooq.JSONB
import org.jooq.impl.DSL
import org.jooq.impl.DefaultExecuteListenerProvider
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.`when`
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.redis.connection.lettuce.LettuceClientConfiguration
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory
import org.springframework.data.redis.core.StringRedisTemplate
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.context.bean.override.mockito.MockitoBean
import org.springframework.transaction.support.TransactionTemplate
import org.testcontainers.containers.GenericContainer
import org.testcontainers.containers.PostgreSQLContainer
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.time.temporal.ChronoUnit
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.sql.DataSource

@SpringBootTest(classes = [MessengerOutboxPublisherApplication::class])
class OutboxClaimRepositoryTests {
    @MockitoBean private lateinit var worker: OutboxPublicationWorker

    @Autowired private lateinit var outboxRepository: OutboxRepository

    @Autowired private lateinit var claimRepository: OutboxClaimRepository

    @Autowired private lateinit var tx: TransactionTemplate

    @Autowired private lateinit var db: DSLContext

    @Autowired private lateinit var redisConnections: LettuceConnectionFactory

    @Autowired private lateinit var dataSource: DataSource

    private val bucketProperties = BucketProperties(true, Duration.ofSeconds(60), Duration.ofSeconds(4))

    @Test
    fun `only live owners claim their buckets and takeover advances the fence`() {
        val leases = OUTBOX_BUCKET_LEASES
        val notifications = mock(BucketSubscriptions::class.java)
        val first = BucketOwnership(db, bucketProperties, notifications, OutboxPublisherProperties())
        val second = BucketOwnership(db, bucketProperties, notifications, OutboxPublisherProperties())
        tx.executeWithoutResult { status ->
            status.setRollbackOnly()
            first.refresh()
            val now = OffsetDateTime.now()
            val initial = first.snapshot(now)
            assertEquals(OutboxBuckets.COUNT, initial.size)
            val cutoff = Instant.ofEpochMilli(initial.values.first().expiresAtMs)
                .atOffset(now.offset).minus(bucketProperties.refresh)
            assertTrue(first.snapshot(cutoff).isEmpty())
            assertEquals(initial, first.snapshot(cutoff.minusNanos(1_000_000)))

            second.refresh()
            assertTrue(second.snapshot(now).isEmpty())
            first.refresh()
            val renewed = first.snapshot(now)
            assertTrue(renewed.size in 1 until initial.size)
            renewed.forEach { (bucket, fence) ->
                assertEquals(initial.getValue(bucket).generation, fence.generation)
            }
            db.update(leases).set(leases.EXPIRES_AT, now.minusSeconds(1))
                .where(leases.BUCKET.notIn(renewed.keys)).execute()
            second.refresh()
            val acquired = second.snapshot(now)
            assertEquals(initial.keys - renewed.keys, acquired.keys)
            acquired.forEach { (bucket, fence) ->
                assertEquals(initial.getValue(bucket).generation + 1, fence.generation)
            }

            val hinted = outboxEvent().copy(bucket = renewed.keys.first())
            val missed = outboxEvent().copy(bucket = renewed.keys.last())
            val right = outboxEvent().copy(bucket = acquired.keys.first())
            val events = listOf(hinted, missed, right)
            outboxRepository.enqueue(events)

            fun claimed(
                owner: BucketOwnership,
                at: OffsetDateTime = now,
            ) = JooqOutboxClaimRepository(db, owner)
                .claim(at, OutboxClaimLimits(1000, 1, 1000), newId(), at.plusSeconds(10))
                .messages()
                .filter { row ->
                    events.any {
                        it.id == row.id
                    }
                }
            assertEquals(renewed, first.claimable(now))
            `when`(notifications.drain()).thenReturn(setOf(hinted.bucket))
            assertEquals(hinted.id, claimed(first).single().id)
            assertTrue(claimed(first).isEmpty())
            assertEquals(missed.id, claimed(first, now.plusSeconds(1)).single().id)
            val transferred = claimed(second).single()
            assertEquals(right.id, transferred.id)
            assertEquals(acquired.getValue(right.bucket), transferred.fence)
        }
    }

    @Test
    fun `a stalled publisher cannot claim rows after expiry takeover or reacquisition`() {
        val leases = OUTBOX_BUCKET_LEASES
        val notifications = mock(BucketSubscriptions::class.java)
        val stale = BucketOwnership(db, bucketProperties, notifications, OutboxPublisherProperties())
        val successor = BucketOwnership(db, bucketProperties, notifications, OutboxPublisherProperties())
        val claims = JooqOutboxClaimRepository(db, stale)
        tx.executeWithoutResult { status ->
            status.setRollbackOnly()
            stale.refresh()
            val sampled = OffsetDateTime.now()
            val row = outboxEvent()
            outboxRepository.enqueue(row)

            fun claimed() = claims.claim(sampled, OutboxClaimLimits(1000, 1, 1000), newId(), sampled.plusSeconds(30))
                .any {
                    it.message.id == row.id
                }

            stale.claimable(sampled)
            `when`(notifications.drain()).thenReturn(setOf(row.bucket))
            val bucket = leases.BUCKET.eq(row.bucket)
            db.update(leases).set(leases.EXPIRES_AT, sampled.minusSeconds(1)).where(bucket).execute()
            assertFalse(claimed())
            db.update(leases).set(leases.OWNER, successor.owner).set(leases.EXPIRES_AT, sampled.plusMinutes(1)).where(bucket).execute()
            assertFalse(claimed())
            db.update(leases).set(leases.OWNER, stale.owner).set(leases.GENERATION, leases.GENERATION.plus(1L)).where(bucket).execute()
            assertFalse(claimed())
            stale.refresh()
            assertTrue(claimed())
        }
    }

    @Test
    fun `redis wakes only the subscribed bucket after commit and never on rollback`() {
        val subscriptions = BucketSubscriptions(redisConnections, bucketProperties)
        val wakeup = OutboxWakeup(dataSource, bucketProperties, StringRedisTemplate(redisConnections))
        val events = JooqOutboxRepository(db, wakeup)
        val signals = LinkedBlockingQueue<Unit>()
        val watched = outboxEvent()
        val other = outboxEvent().copy(bucket = (watched.bucket + 1) % OutboxBuckets.COUNT)
        try {
            subscriptions.follow(setOf(watched.bucket))
            subscriptions.signal = { signals.add(Unit) }
            tx.executeWithoutResult {
                events.enqueue(other)
            }
            assertNull(signals.poll(300, TimeUnit.MILLISECONDS))
            tx.executeWithoutResult {
                events.enqueue(watched)
                it.setRollbackOnly()
            }
            assertNull(signals.poll(300, TimeUnit.MILLISECONDS))
            tx.executeWithoutResult {
                events.enqueue(watched)
                assertNull(signals.poll(300, TimeUnit.MILLISECONDS))
            }
            assertEquals(Unit, signals.poll(5, TimeUnit.SECONDS))
            assertEquals(setOf(watched.bucket), subscriptions.drain())
            assertTrue(subscriptions.drain().isEmpty())
        } finally {
            subscriptions.close()
            wakeup.close()
            db.deleteFrom(MESSENGER_OUTBOX_EVENTS).where(MESSENGER_OUTBOX_EVENTS.ID.`in`(watched.id.value, other.id.value)).execute()
        }
    }

    @Test
    fun `a disconnected owner restores its wakeup subscription without a lease change`() {
        val name = "bucket-${newId()}"
        val config = LettuceClientConfiguration.builder().clientName(name).build()
        val factory = LettuceConnectionFactory(requireNotNull(redisConnections.standaloneConfiguration), config)
        factory.afterPropertiesSet()
        val subscriptions = BucketSubscriptions(factory, bucketProperties)
        val watched = setOf(outboxEvent().bucket)
        val signals = LinkedBlockingQueue<Unit>()
        try {
            subscriptions.follow(watched)
            subscriptions.signal = { signals.add(Unit) }
            val redis = redisConnections.nativeClient as RedisClient
            redis.connect()
                .use { connection ->
                    val commands = connection.sync()
                    val subscriber = commands.clientList().lineSequence()
                        .single {
                            it.contains(" name=$name ") && it.contains(" ssub=1 ")
                        }
                    val id = subscriber.substringAfter("id=").substringBefore(' ').toLong()
                    assertEquals(1L, commands.clientKill(KillArgs.Builder.id(id)))
                    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
                    while (signals.poll(50, TimeUnit.MILLISECONDS) == null) {
                        assertTrue(System.nanoTime() < deadline, "Owner did not refresh its subscriptions")
                        subscriptions.follow(watched)
                    }
                    assertEquals(1L, commands.spublish(OutboxBuckets.channel(watched.single()), "1"))
                    assertEquals(Unit, signals.poll(5, TimeUnit.SECONDS))
                }
        } finally {
            subscriptions.close()
            factory.destroy()
        }
    }

    private val executor = Executors.newVirtualThreadPerTaskExecutor()

    @AfterEach
    fun stopConcurrentTasks() {
        executor.shutdownNow()
        check(executor.awaitTermination(10, TimeUnit.SECONDS)) {
            "Concurrent test tasks did not terminate"
        }
    }

    private fun <T> concurrently(
        task: () -> T,
    ): CompletableFuture<T> = CompletableFuture.supplyAsync({ task() }, executor)

    @Test
    fun `expired group prefixes transfer ownership without changing publication order`() {
        val room = "group:${newId()}"
        val ids = List(3) {
            EventId(newId())
        }
        outboxRepository.enqueue(
            ids.map {
                OutboxMessage(it, room, "{}")
            },
        )
        ids.forEach {
            db.update(MESSENGER_OUTBOX_EVENTS).set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, OffsetDateTime.parse("1970-01-01T00:00:00Z"))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(it.value)).execute()
        }
        val now = OffsetDateTime.now().truncatedTo(ChronoUnit.MICROS)
        val firstClaim = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 3, 1000), "expired-a", now.plusSeconds(30))
        }
            .filter {
                it.message.room == room
            }
        assertEquals(
            listOf(Triple(1, null, true), Triple(1, null, false), Triple(1, null, false)),
            firstClaim.map {
                Triple(it.attempt, it.previousLeaseUntil, it.anchor)
            },
        )
        val future = now.plusSeconds(31)
        val retried = tx.execute {
            claimRepository.claim(future, OutboxClaimLimits(1000, 3, 1000), "expired-b", future.plusSeconds(30))
        }
            .filter {
                it.message.room == room
            }
        assertEquals(
            List(3) {
                2 to now.plusSeconds(30).toInstant()
            },
            retried.map {
                it.attempt to it.previousLeaseUntil?.toInstant()
            },
        )
        assertEquals(ids, retried.messages().map(OutboxMessage::id))
        assertThrows(IllegalStateException::class.java) {
            claimRepository.complete(ids, "expired-a")
        }
        claimRepository.complete(ids, "expired-b")
    }

    @Test
    fun `row states classify the oldest pending window by the claim predicate`() {
        val ancient = OffsetDateTime.parse("1900-01-01T00:00:00Z")
        val inFlight = "group:${newId()}"
        val idle = "group:${newId()}"
        val user = "user:${newId()}"
        val rows = listOf(inFlight, inFlight, inFlight, idle, idle, user, user)
            .map {
                OutboxMessage(EventId(newId()), it, "{}")
            }
        outboxRepository.enqueue(rows)
        rows.forEachIndexed { index, row ->
            db.update(MESSENGER_OUTBOX_EVENTS).set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, ancient.plusSeconds(index.toLong()))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(row.id.value)).execute()
        }
        val now = OffsetDateTime.now()

        fun lease(
            row: OutboxMessage,
            until: OffsetDateTime,
        ) = db.update(MESSENGER_OUTBOX_EVENTS)
            .set(MESSENGER_OUTBOX_EVENTS.LEASE_OWNER, "states")
            .set(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL, until)
            .where(MESSENGER_OUTBOX_EVENTS.ID.eq(row.id.value)).execute()
        lease(rows[0], now.plusSeconds(30))
        lease(rows[5], now.minusSeconds(1))
        try {
            val states = claimRepository.oldestRowStates(now, rows.size)
            assertEquals(
                mapOf(OutboxRowState.LEASED to 1L, OutboxRowState.BLOCKED to 3L, OutboxRowState.CLAIMABLE to 3L),
                states.rows,
            )
            assertEquals(
                mapOf(
                    OutboxRowState.LEASED to ancient.toInstant(),
                    OutboxRowState.BLOCKED to ancient.plusSeconds(1).toInstant(),
                    OutboxRowState.CLAIMABLE to ancient.plusSeconds(3).toInstant(),
                ),
                states.oldestCreatedAt.mapValues {
                    it.value.toInstant()
                },
            )
            assertTrue(states.truncated)
            assertEquals(2L, claimRepository.oldestRowStates(now, 2).examined)
        } finally {
            db.deleteFrom(MESSENGER_OUTBOX_EVENTS).where(
                MESSENGER_OUTBOX_EVENTS.ID.`in`(
                    rows.map {
                        it.id.value
                    },
                ),
            ).execute()
        }
    }

    @Test
    fun `group prefix stops before an unavailable earlier event`() {
        val room = "group:${newId()}"
        val ids = List(3) {
            EventId(newId())
        }
        outboxRepository.enqueue(
            ids.map {
                OutboxMessage(it, room, "{}")
            },
        )
        val now = OffsetDateTime.now()
        val lease = now.plusSeconds(30)
        db.update(MESSENGER_OUTBOX_EVENTS)
            .set(MESSENGER_OUTBOX_EVENTS.LEASE_OWNER, "barrier-b")
            .set(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL, lease)
            .where(MESSENGER_OUTBOX_EVENTS.ID.eq(ids[1].value)).execute()
        assertEquals(
            listOf(ids[0]),
            tx.execute {
                claimRepository.claim(now, OutboxClaimLimits(1000, 10, 1000), "barrier-a", lease).messages()
            }
                .filter {
                    it.room == room
                }
                .map(OutboxMessage::id),
        )
        claimRepository.complete(listOf(ids[0]), "barrier-a")
        claimRepository.complete(listOf(ids[1]), "barrier-b")
        val last = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 10, 1000), "barrier-a", lease).messages()
        }
            .single {
                it.room == room
            }
        assertEquals(ids[2], last.id)
        claimRepository.complete(listOf(last.id), "barrier-a")
    }

    @Test
    fun `group tail claims are bounded and cannot overtake another publisher`() {
        val room = "group:${newId()}"
        val ids = List(5) {
            EventId(newId())
        }
        outboxRepository.enqueue(
            ids.map {
                OutboxMessage(it, room, "{}")
            },
        )
        ids.forEach {
            db.update(MESSENGER_OUTBOX_EVENTS).set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, OffsetDateTime.parse("1980-01-01T00:00:00Z"))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(it.value)).execute()
        }
        val now = OffsetDateTime.now()
        val lease = now.plusSeconds(30)
        val prefix = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 3, 1000), "prefix-a", lease).messages()
        }
            .filter {
                it.room == room
            }
        assertEquals(ids.subList(0, 3), prefix.map(OutboxMessage::id))
        assertEquals(
            List(3) {
                Instant.parse("1980-01-01T00:00:00Z")
            },
            prefix.map {
                it.createdAt?.toInstant()
            },
        )
        assertEquals(
            emptyList<OutboxMessage>(),
            tx.execute {
                claimRepository.claim(now, OutboxClaimLimits(1000, 3, 1000), "prefix-b", lease).messages()
            }
                .filter {
                    it.room == room
                },
        )
        claimRepository.complete(listOf(prefix[0].id), "prefix-a")
        assertEquals(
            emptyList<OutboxMessage>(),
            tx.execute {
                claimRepository.claim(now, OutboxClaimLimits(1000, 3, 1000), "prefix-b", lease).messages()
            }
                .filter {
                    it.room == room
                },
        )
        claimRepository.complete(prefix.drop(1).map(OutboxMessage::id), "prefix-a")
        val next = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 1, 1000), "prefix-b", lease).messages()
        }
            .single {
                it.room == room
            }
        assertEquals(ids[3], next.id)
        claimRepository.complete(listOf(next.id), "prefix-b")
        val last = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 1, 1000), "prefix-b", lease).messages()
        }
            .single {
                it.room == room
            }
        assertEquals(ids[4], last.id)
        claimRepository.complete(listOf(last.id), "prefix-b")
    }

    @Test
    fun `one claim leases every head before tails and keeps each group prefix ordered`() {
        val first = "group:${newId()}"
        val second = "group:${newId()}"
        val user = "user:${newId()}"
        val rows = listOf(first, first, first, second, user, second)
            .map {
                OutboxMessage(EventId(newId()), it, "{}")
            }
        val claimed = claimInOrder(rows, OutboxClaimLimits(3, 3, 4))

        assertEquals(
            listOf(rows[0].id to true, rows[3].id to true, rows[4].id to true, rows[1].id to false),
            claimed,
        )
    }

    @Test
    fun `read hints and ordered prefixes share one group budget`() {
        val room = "group:${newId()}"
        val ordered = OutboxMessage(EventId(newId()), room, "{}", groupPublicationOrder = 2L)
        val tail = ordered.copy(id = EventId(newId()), groupPublicationOrder = 4L)
        val hint = ordered.copy(id = EventId(newId()), groupPublicationOrder = UNORDERED_GROUP_HINT)
        val rows = listOf(ordered, hint, tail)
        for (limit in 1..3) {
            val claimed = claimInOrder(rows, OutboxClaimLimits(2, limit, 3))
            assertEquals(
                rows.take(limit).map(OutboxMessage::id),
                claimed.map {
                    it.first
                },
            )
        }
        assertEquals(listOf(hint.id to true), claimInOrder(listOf(hint, ordered, tail), OutboxClaimLimits(2, 1, 3)))
        val hintsFirst = listOf(hint, hint.copy(id = EventId(newId())), ordered, tail)
        assertEquals(
            hintsFirst.take(3)
                .map {
                    it.id to true
                },
            claimInOrder(hintsFirst, OutboxClaimLimits(3, 4, 3)),
        )
    }

    @Test
    fun `a busy user room is capped at the per-room row limit`() {
        val busy = "user:${newId()}"
        val other = "group:${newId()}"
        val rows = listOf(busy, busy, busy, busy, other)
            .map {
                OutboxMessage(EventId(newId()), it, "{}")
            }
        val claimed = claimInOrder(rows, OutboxClaimLimits(10, 2, 3))

        assertEquals(
            setOf(rows[0].id, rows[1].id, rows[4].id),
            claimed.map {
                it.first
            }.toSet(),
        )
    }

    private fun claimInOrder(
        rows: List<OutboxMessage>,
        limits: OutboxClaimLimits,
    ): List<Pair<EventId, Boolean>> {
        outboxRepository.enqueue(rows)
        rows.forEachIndexed { index, row ->
            db.update(MESSENGER_OUTBOX_EVENTS)
                .set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, OffsetDateTime.parse("1970-01-02T00:00:00Z").plusSeconds(index.toLong()))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(row.id.value)).execute()
        }
        val now = OffsetDateTime.now()
        try {
            return tx.execute {
                claimRepository.claim(now, limits, "prefixes", now.plusSeconds(30))
            }
                .map {
                    it.message.id to it.anchor
                }
        } finally {
            db.deleteFrom(MESSENGER_OUTBOX_EVENTS).where(
                MESSENGER_OUTBOX_EVENTS.ID.`in`(
                    rows.map {
                        it.id.value
                    },
                ),
            ).execute()
        }
    }

    @Test
    fun `a claim with group tails runs as one statement`() {
        val room = "group:${newId()}"
        val ids = List(3) {
            EventId(newId())
        }
        outboxRepository.enqueue(
            ids.map {
                OutboxMessage(it, room, "{}")
            },
        )
        ids.forEach {
            db.update(MESSENGER_OUTBOX_EVENTS).set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, OffsetDateTime.parse("1970-01-03T00:00:00Z"))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(it.value)).execute()
        }
        val statements = AtomicInteger()
        val counting = JooqOutboxClaimRepository(
            DSL.using(
                db.configuration().derive(
                    DefaultExecuteListenerProvider(
                        object : ExecuteListener {
                            override fun executeStart(
                                ctx: ExecuteContext,
                            ) {
                                statements.incrementAndGet()
                            }
                        },
                    ),
                ),
            ),
        )
        val now = OffsetDateTime.now()

        val claimed = tx.execute {
            counting.claim(now, OutboxClaimLimits(1, 3, 3), "one-statement", now.plusSeconds(30))
        }

        assertEquals(1, statements.get())
        assertEquals(ids, claimed.messages().map(OutboxMessage::id))
        claimRepository.complete(ids, "one-statement")
    }

    @Test
    fun `concurrent publishers skip locked events and claim distinct ordered work`() {
        val room = "user:${newId()}"
        val ids = List(3) {
            EventId(newId())
        }
            .sortedBy {
                it.value
            }
        outboxRepository.enqueue(
            messages = ids.map {
                OutboxMessage(id = it, room = room, payload = "{}")
            },
        )
        ids.forEach {
            db.update(MESSENGER_OUTBOX_EVENTS).set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, OffsetDateTime.parse("1990-01-01T00:00:00Z"))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(it.value)).execute()
        }
        val now = OffsetDateTime.now()
        val locked = CountDownLatch(1)
        val release = CountDownLatch(1)
        val first = concurrently {
            tx.execute {
                val claimed = claimRepository.claim(
                    now = now,
                    limits = OutboxClaimLimits(1, 1, 1),
                    owner = "claim-first",
                    leaseUntil = now.plusSeconds(30),
                ).messages()
                locked.countDown()
                check(release.await(10, TimeUnit.SECONDS))
                claimed
            }
        }

        try {
            assertTrue(locked.await(10, TimeUnit.SECONDS))
            val second = concurrently {
                tx.execute {
                    claimRepository.claim(
                        now = now,
                        limits = OutboxClaimLimits(2, 2, 2),
                        owner = "claim-second",
                        leaseUntil = now.plusSeconds(30),
                    ).messages()
                }
            }.get(5, TimeUnit.SECONDS)

            assertEquals(
                ids.drop(1),
                second.map {
                    it.id
                },
            )
            claimRepository.complete(
                ids = second.map {
                    it.id
                },
                owner = "claim-second",
            )
        } finally {
            release.countDown()
        }
        assertEquals(
            ids.take(1),
            first.get(5, TimeUnit.SECONDS)
                .map {
                    it.id
                },
        )
        claimRepository.complete(ids = ids.take(1), owner = "claim-first")
    }

    @Test
    fun `outbox completion deletes only rows leased by this publisher`() {
        val owned = newId()
        val other = newId()
        val payload = JSONB.valueOf("{}")
        db.insertInto(
            MESSENGER_OUTBOX_EVENTS,
            MESSENGER_OUTBOX_EVENTS.ID,
            MESSENGER_OUTBOX_EVENTS.ROOM,
            MESSENGER_OUTBOX_EVENTS.PAYLOAD,
            MESSENGER_OUTBOX_EVENTS.LEASE_OWNER,
        ).values(owned, "user:test", payload, "publisher-a")
            .values(other, "user:test", payload, "publisher-b")
            .execute()

        claimRepository.complete(listOf(EventId(owned)), "publisher-a")

        assertEquals(0, db.fetchCount(MESSENGER_OUTBOX_EVENTS, MESSENGER_OUTBOX_EVENTS.ID.eq(owned)))
        assertEquals(1, db.fetchCount(MESSENGER_OUTBOX_EVENTS, MESSENGER_OUTBOX_EVENTS.ID.eq(other)))
    }

    @Test
    fun `group room events wait for earlier publication across publisher claims`() {
        val room = "group:${newId()}"
        val ids = listOf(newId(), newId()).sortedDescending()
        outboxRepository.enqueue(
            listOf(
                OutboxMessage(EventId(ids[0]), room, """{"type":"member_removed"}"""),
                OutboxMessage(EventId(ids[1]), room, """{"type":"message_saved"}"""),
            ),
        )
        ids.forEach {
            db.update(MESSENGER_OUTBOX_EVENTS).set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, OffsetDateTime.parse("1989-01-01T00:00:00Z"))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(it)).execute()
        }
        val now = OffsetDateTime.now()

        val firstClaim = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 1, 1000), "group-order-first", now.plusSeconds(30)).messages()
        }
        assertEquals(
            listOf(EventId(ids[0])),
            firstClaim.filter {
                it.room == room
            }
                .map {
                    it.id
                },
        )

        val blockedClaim = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 1, 1000), "group-order-second", now.plusSeconds(30)).messages()
        }
        assertEquals(
            emptyList<String>(),
            blockedClaim.filter {
                it.room == room
            }
                .map {
                    it.id
                },
        )

        claimRepository.complete(listOf(EventId(ids[0])), "group-order-first")
        val secondClaim = tx.execute {
            claimRepository.claim(now, OutboxClaimLimits(1000, 1, 1000), "group-order-second", now.plusSeconds(30)).messages()
        }
        assertEquals(
            listOf(EventId(ids[1])),
            secondClaim.filter {
                it.room == room
            }
                .map {
                    it.id
                },
        )
        claimRepository.complete(listOf(EventId(ids[1])), "group-order-second")
    }

    @Test
    fun `a failed group prefix becomes claimable after its retry delay in publication order`() {
        val room = "group:${newId()}"
        val ids = List(3) {
            EventId(newId())
        }
        outboxRepository.enqueue(
            ids.map {
                OutboxMessage(it, room, "{}")
            },
        )
        ids.forEach {
            db.update(MESSENGER_OUTBOX_EVENTS).set(MESSENGER_OUTBOX_EVENTS.CREATED_AT, OffsetDateTime.parse("1960-01-01T00:00:00Z"))
                .where(MESSENGER_OUTBOX_EVENTS.ID.eq(it.value)).execute()
        }
        val now = OffsetDateTime.now().truncatedTo(ChronoUnit.MICROS)
        val limits = OutboxClaimLimits(1000, 3, 1000)

        fun claimRoom(
            at: OffsetDateTime,
            owner: String,
        ): List<EventId> = tx.execute {
            claimRepository.claim(at, limits, owner, at.plusSeconds(30))
        }
            .filter {
                it.message.room == room
            }
            .map {
                it.message.id
            }

        assertEquals(ids, claimRoom(now, "retry-a"))
        claimRepository.complete(ids.take(1), "retry-a")
        val retryAt = now.plusSeconds(2)
        assertEquals(
            0,
            tx.execute {
                claimRepository.release(ids.drop(1), "retry-other", retryAt)
            },
        )
        assertEquals(
            2,
            tx.execute {
                claimRepository.release(ids.drop(1), "retry-a", retryAt)
            },
        )
        assertEquals(
            List(2) {
                retryAt.toInstant()
            },
            ids.drop(1)
                .map { id ->
                    db.select(MESSENGER_OUTBOX_EVENTS.LEASE_UNTIL).from(MESSENGER_OUTBOX_EVENTS)
                        .where(MESSENGER_OUTBOX_EVENTS.ID.eq(id.value)).fetchSingle().value1()!!.toInstant()
                },
        )
        assertEquals(
            0,
            tx.execute {
                claimRepository.release(ids.drop(1), "retry-a", now.plusSeconds(20))
            },
        )

        assertEquals(emptyList<EventId>(), claimRoom(now.plusSeconds(1), "retry-b"))
        assertEquals(ids.drop(1), claimRoom(retryAt.plusNanos(1_000), "retry-b"))
        assertThrows(IllegalStateException::class.java) {
            claimRepository.complete(ids.drop(1), "retry-a")
        }
        assertEquals(
            0,
            tx.execute {
                claimRepository.release(ids.drop(1), "retry-a", retryAt.plusSeconds(1))
            },
        )
        claimRepository.complete(ids.drop(1), "retry-b")
    }

    companion object {
        private val postgres by lazy {
            PostgreSQLContainer<Nothing>("postgres:19-alpine")
                .apply {
                    start()
                }
        }

        private val redis by lazy {
            GenericContainer("redis:7.4-alpine").withExposedPorts(6379)
                .apply {
                    start()
                }
        }

        @JvmStatic
        @DynamicPropertySource
        fun properties(
            registry: DynamicPropertyRegistry,
        ) {
            val externalUrl = System.getenv("MESSENGER_TEST_DATABASE_URL")
            if (externalUrl == null) {
                registry.add("spring.datasource.url", postgres::getJdbcUrl)
                registry.add("spring.datasource.username", postgres::getUsername)
                registry.add("spring.datasource.password", postgres::getPassword)
            } else {
                registry.add("spring.datasource.url") {
                    externalUrl
                }
                registry.add("spring.datasource.username") {
                    requireNotNull(System.getenv("MESSENGER_TEST_DATABASE_USER"))
                }
                registry.add("spring.datasource.password") {
                    requireNotNull(System.getenv("MESSENGER_TEST_DATABASE_PASSWORD"))
                }
            }
            registry.add("spring.data.redis.url") {
                System.getenv("REDIS_TEST_URL") ?: "redis://${redis.host}:${redis.getMappedPort(6379)}"
            }
        }
    }
}
