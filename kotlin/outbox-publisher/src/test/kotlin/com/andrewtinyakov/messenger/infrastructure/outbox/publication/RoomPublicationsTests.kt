package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.MemoryOutbox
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
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class RoomPublicationsTests {
    @Test
    fun `a slow room keeps only its own slot while the next claim publishes other rooms`() {
        val slow = outboxEvent("user:slow-${newId()}")
        val fast = outboxEvent("user:fast-${newId()}")
        val next = outboxEvent("user:next-${newId()}")
        val storage = MemoryOutbox(listOf(slow, fast, next))
        val release = CountDownLatch(1)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val properties = OutboxPublisherProperties(concurrency = 2, refillRooms = 1)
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
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val done = CountDownLatch(ordered.size)
        val properties = OutboxPublisherProperties(pollInterval = Duration.ofSeconds(10), roomBatchSize = 1)
        val worker = OutboxPublicationWorker(
            { throw SQLException("listen unavailable") },
            service(storage, properties) {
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

    private fun service(
        storage: MemoryOutbox,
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
