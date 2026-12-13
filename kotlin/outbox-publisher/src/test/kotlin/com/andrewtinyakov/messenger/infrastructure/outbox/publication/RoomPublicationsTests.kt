package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.MAX_EVENT_BYTES
import com.andrewtinyakov.messenger.infrastructure.outbox.MemoryOutbox
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimLimits
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimRepository
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import com.andrewtinyakov.messenger.infrastructure.outbox.outboxEvent
import com.andrewtinyakov.messenger.infrastructure.outbox.outboxTransactions
import com.andrewtinyakov.messenger.shared.id.newId
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.sql.SQLException
import java.time.Clock
import java.time.Duration
import java.time.OffsetDateTime
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class RoomPublicationsTests {
    @Test
    fun `a slow room keeps only its own slot while the next claim publishes other rooms`() {
        val slow = outboxEvent("user:slow-${newId()}")
        val fast = outboxEvent("user:fast-${newId()}")
        val next = outboxEvent("user:next-${newId()}")
        val storage = MemoryOutbox(listOf(slow, fast, next))
        val release = CountDownLatch(1)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val properties = OutboxPublisherProperties(concurrency = 2)
        val service = service(storage, properties) {
            if (it.id == slow.id) {
                check(release.await(5, TimeUnit.SECONDS))
            }
            published.add(it)
        }
        RoomPublications(properties)
            .use { publications ->
                try {
                    val first = service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO, publications)
                    assertEquals(2, first.claimed)
                    val second = service.publishBatch(OutboxClaimTrigger.CONTINUED, Duration.ZERO, publications)

                    assertEquals(1, second.claimed)
                    assertEquals(1, second.await())
                    assertEquals(setOf(fast, next), published.toSet())
                    assertEquals(listOf(slow), storage.remaining())
                    release.countDown()
                    assertEquals(2, first.await())
                } finally {
                    release.countDown()
                }
            }
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `a backlogged claim needs free rooms but only one free row`() {
        val slowRoom = "user:slow-${newId()}"
        val slow = List(3) {
            outboxEvent(slowRoom)
        }
        val fast = outboxEvent("user:fast-${newId()}")
        val next = outboxEvent("user:next-${newId()}")
        val storage = MemoryOutbox(slow + fast + next)
        val release = CountDownLatch(1)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val properties = OutboxPublisherProperties(concurrency = 4, batchBytes = 4 * MAX_EVENT_BYTES)
        val service = service(storage, properties) {
            if (it.room == slowRoom) {
                check(release.await(5, TimeUnit.SECONDS))
            }
            published.add(it)
        }
        RoomPublications(properties)
            .use { publications ->
                try {
                    val first = service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO, publications)
                    assertEquals(4, first.claimed)
                    val second = CompletableFuture.supplyAsync {
                        service.publishBatch(OutboxClaimTrigger.CONTINUED, Duration.ZERO, publications)
                    }
                        .get(2, TimeUnit.SECONDS)

                    assertEquals(1, second.await())
                    assertEquals(setOf(fast, next), published.toSet())
                    release.countDown()
                    assertEquals(4, first.await())
                } finally {
                    release.countDown()
                }
            }
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `a claim waits until a room slot is free`() {
        val slow = outboxEvent("user:slow-${newId()}")
        val later = outboxEvent("user:later-${newId()}")
        val storage = MemoryOutbox(listOf(slow, later))
        val release = CountDownLatch(1)
        val properties = OutboxPublisherProperties(concurrency = 1)
        val service = service(storage, properties) {
            if (it.id == slow.id) {
                check(release.await(5, TimeUnit.SECONDS))
            }
        }
        RoomPublications(properties)
            .use { publications ->
                try {
                    val first = service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO, publications)
                    val second = CompletableFuture.supplyAsync {
                        service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO, publications)
                    }

                    Thread.sleep(200)
                    assertFalse(second.isDone)
                    assertEquals(listOf(slow, later), storage.remaining())
                    release.countDown()
                    assertEquals(1, first.await())
                    assertEquals(1, second.get(5, TimeUnit.SECONDS).await())
                } finally {
                    release.countDown()
                }
            }
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `a finished group room wakes the claim for its next event before the poll interval`() {
        val room = "group:test-${newId()}"
        val ordered = List(3) {
            outboxEvent(room).copy(groupPublicationOrder = it.toLong() + 1)
        }
        val storage = MemoryOutbox(ordered)
        val followUp = CountDownLatch(2)
        val repository = object : OutboxClaimRepository by storage {
            override fun claim(
                now: OffsetDateTime,
                limits: OutboxClaimLimits,
                owner: String,
                leaseUntil: OffsetDateTime,
            ): List<ClaimedOutboxMessage> =
                storage.claim(now, limits, owner, leaseUntil)
                    .also {
                        followUp.countDown()
                    }
        }
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val done = CountDownLatch(ordered.size)
        val properties = OutboxPublisherProperties(pollInterval = Duration.ofSeconds(10), roomBatchSize = 1)
        val worker = OutboxPublicationWorker(
            { throw SQLException("listen unavailable") },
            service(repository, properties) {
                if (it.id == ordered.first().id) {
                    check(followUp.await(2, TimeUnit.SECONDS))
                }
                published.add(it)
                done.countDown()
            },
            properties,
        )
        worker.start()
        try {
            assertTrue(done.await(3, TimeUnit.SECONDS))
        } finally {
            worker.stop()
        }
        assertEquals(ordered, published.toList())
    }

    @Test
    fun `a claim that leaves its limits unfilled waits for a wakeup instead of claiming again`() {
        val event = outboxEvent("user:test-${newId()}")
        val storage = MemoryOutbox(listOf(event))
        val claims = AtomicInteger()
        val repository = object : OutboxClaimRepository by storage {
            override fun claim(
                now: OffsetDateTime,
                limits: OutboxClaimLimits,
                owner: String,
                leaseUntil: OffsetDateTime,
            ): List<ClaimedOutboxMessage> =
                storage.claim(now, limits, owner, leaseUntil)
                    .also {
                        claims.incrementAndGet()
                    }
        }
        val published = CountDownLatch(1)
        val properties = OutboxPublisherProperties(pollInterval = Duration.ofSeconds(10))
        val worker = OutboxPublicationWorker(
            { throw SQLException("listen unavailable") },
            service(repository, properties) {
                published.countDown()
            },
            properties,
        )
        worker.start()
        try {
            assertTrue(published.await(2, TimeUnit.SECONDS))
            Thread.sleep(300)

            assertEquals(1, claims.get())
        } finally {
            worker.stop()
        }
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `a user room capped at the per-room limit is claimed again without a wakeup`() {
        val room = "user:busy-${newId()}"
        val rows = List(3) {
            outboxEvent(room)
        }
        val storage = MemoryOutbox(rows)
        val done = CountDownLatch(rows.size)
        val properties = OutboxPublisherProperties(pollInterval = Duration.ofSeconds(10), roomBatchSize = 1)
        val worker = OutboxPublicationWorker(
            { throw SQLException("listen unavailable") },
            service(storage, properties) {
                done.countDown()
            },
            properties,
        )
        worker.start()
        try {
            assertTrue(done.await(3, TimeUnit.SECONDS))
        } finally {
            worker.stop()
        }
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `a claim whose heads fill the room limit within fewer rooms claims again without a wakeup`() {
        val busy = "user:busy-${newId()}"
        val first = List(2) {
            outboxEvent(busy)
        }
        val others = List(3) {
            outboxEvent("user:other-${newId()}")
        }
        val storage = MemoryOutbox(first + others)
        val done = CountDownLatch(first.size + others.size)
        val properties = OutboxPublisherProperties(pollInterval = Duration.ofSeconds(10), concurrency = 3)
        val worker = OutboxPublicationWorker(
            { throw SQLException("listen unavailable") },
            service(storage, properties) {
                done.countDown()
            },
            properties,
        )
        worker.start()
        try {
            assertTrue(done.await(3, TimeUnit.SECONDS))
        } finally {
            worker.stop()
        }
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `a row budget below the refill threshold keeps draining`() {
        val rows = List(6) {
            outboxEvent("user:test-${newId()}")
        }
        val storage = MemoryOutbox(rows)
        val done = CountDownLatch(rows.size)
        val properties = OutboxPublisherProperties(
            pollInterval = Duration.ofSeconds(10),
            concurrency = 4,
            batchBytes = 2 * MAX_EVENT_BYTES,
        )
        val worker =
            OutboxPublicationWorker(
                { throw SQLException("listen unavailable") },
                service(storage, properties) {
                    done.countDown()
                },
                properties,
            )
        worker.start()
        try {
            assertTrue(done.await(3, TimeUnit.SECONDS))
        } finally {
            worker.stop()
        }
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `a restart waits for room tasks that outlive the stop timeout`() {
        val held = outboxEvent("user:held-${newId()}")
        val storage = MemoryOutbox(listOf(held))
        val claims = AtomicInteger()
        val repository = object : OutboxClaimRepository by storage {
            override fun claim(
                now: OffsetDateTime,
                limits: OutboxClaimLimits,
                owner: String,
                leaseUntil: OffsetDateTime,
            ): List<ClaimedOutboxMessage> =
                storage.claim(now, limits, owner, leaseUntil)
                    .also {
                        claims.incrementAndGet()
                    }
        }
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val properties = OutboxPublisherProperties(pollInterval = Duration.ofMillis(100), workerJoinTimeout = Duration.ofMillis(100))
        val worker = OutboxPublicationWorker(
            { throw SQLException("listen unavailable") },
            service(repository, properties) {
                if (it.id == held.id) {
                    started.countDown()
                    while (release.count > 0) {
                        runCatching {
                            release.await()
                        }
                    }
                }
            },
            properties,
        )
        worker.start()
        try {
            assertTrue(started.await(2, TimeUnit.SECONDS))
            worker.stop()
            val stoppedAt = claims.get()
            worker.start()
            Thread.sleep(300)

            assertEquals(stoppedAt, claims.get())
        } finally {
            release.countDown()
        }
        val restarted = claims.get()
        try {
            val deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos()
            while (claims.get() == restarted && System.nanoTime() < deadline) {
                worker.start()
                Thread.sleep(20)
            }
            assertTrue(claims.get() > restarted)
        } finally {
            worker.stop()
        }
        assertTrue(storage.remaining().isEmpty())
    }

    private fun service(
        storage: OutboxClaimRepository,
        properties: OutboxPublisherProperties,
        publish: (OutboxMessage) -> Unit,
    ) = OutboxPublicationService(
        outboxClaimRepository = storage,
        tx = outboxTransactions(),
        outboxEventPublisher = OutboxEventPublisher(publish),
        metrics = OutboxMetrics(SimpleMeterRegistry(), Clock.systemUTC()),
        clock = Clock.systemUTC(),
        properties = properties,
    )
}
