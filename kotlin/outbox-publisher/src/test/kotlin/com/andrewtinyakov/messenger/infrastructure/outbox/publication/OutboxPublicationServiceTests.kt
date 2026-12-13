package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.ClaimedOutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.EventId
import com.andrewtinyakov.messenger.infrastructure.outbox.MAX_EVENT_BYTES
import com.andrewtinyakov.messenger.infrastructure.outbox.MemoryOutbox
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimLimits
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimRepository
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.messages
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import com.andrewtinyakov.messenger.infrastructure.outbox.outboxEvent
import com.andrewtinyakov.messenger.infrastructure.outbox.outboxTransactions
import com.andrewtinyakov.messenger.shared.id.newId
import io.micrometer.core.instrument.Counter
import io.micrometer.core.instrument.Meter
import io.micrometer.core.instrument.config.MeterFilter
import io.micrometer.core.instrument.config.MeterFilterReply
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import jdk.jfr.Recording
import jdk.jfr.consumer.RecordingFile
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.doThrow
import org.mockito.Mockito.mock
import org.mockito.Mockito.never
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionStatus
import org.springframework.transaction.support.TransactionTemplate
import java.nio.file.Files
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class OutboxPublicationServiceTests {
    @Test
    fun `claim commit failure does not count claimed work or begin publication`() {
        val row = outboxEvent()
        val manager = mock(PlatformTransactionManager::class.java)
        val status = mock(TransactionStatus::class.java)
        `when`(manager.getTransaction(any())).thenReturn(status)
        doThrow(IllegalStateException("Commit failed")).`when`(manager).commit(status)
        val metrics = SimpleMeterRegistry()
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            MemoryOutbox(listOf(row)),
            OutboxEventPublisher {
                published.add(it)
            },
            metrics = metrics,
            tx = TransactionTemplate(manager),
        )

        assertThrows(IllegalStateException::class.java) {
            service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO)
        }

        assertTrue(published.isEmpty())
        assertEquals(1.0, metrics.get("messenger.outbox.claims").tags("trigger", "notified", "result", "failed").counter().count())
        assertEquals(
            0L,
            metrics.find("messenger.outbox.claim.wait").timers()
                .sumOf {
                    it.count()
                },
        )
        assertEquals(0.0, metrics.get("messenger.outbox.claimed").counter().count())
        assertEquals(
            0.0,
            metrics.find("messenger.outbox.publish").counters()
                .sumOf {
                    it.count()
                },
        )
        assertBatch(metrics, "failed")
        assertPhase(metrics, "claim", "failure")
    }

    @Test
    fun `competing group prefixes share both item and byte budgets`() {
        val settings = listOf(
            OutboxPublisherProperties(batchSize = 3, batchBytes = 10 * MAX_EVENT_BYTES, concurrency = 2, roomBatchSize = 3),
            OutboxPublisherProperties(batchSize = 10, batchBytes = 3 * MAX_EVENT_BYTES, concurrency = 2, roomBatchSize = 3),
        )
        for (properties in settings) {
            val rows = List(2) {
                val room = "group:test-${newId()}"
                List(3) { order ->
                    outboxEvent(room).copy(groupPublicationOrder = order.toLong() + 1)
                }
            }.flatten()
            val repository = MemoryOutbox(rows)
            val started = CountDownLatch(2)
            val published = ConcurrentLinkedQueue<OutboxMessage>()
            val service = publicationService(
                repository,
                OutboxEventPublisher {
                    if (it.groupPublicationOrder == 1L) {
                        started.countDown()
                        check(started.await(2, TimeUnit.SECONDS))
                    }
                    published.add(it)
                },
                properties,
            )
            assertEquals(3, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
            assertEquals(3, published.size)
            assertEquals(3, repository.remaining().size)
            published.groupBy {
                it.room
            }.values.forEach { prefix ->
                assertEquals(
                    (1L..prefix.size.toLong()).toList(),
                    prefix.map {
                        it.groupPublicationOrder
                    },
                )
            }
        }
    }

    @Test
    fun `unused group tail budget remains available to another room`() {
        val first = outboxEvent().copy(groupPublicationOrder = 1)
        val room = "group:test-${newId()}"
        val ordered = List(5) {
            outboxEvent(room).copy(groupPublicationOrder = it.toLong() + 1)
        }
        val storage = MemoryOutbox(listOf(first) + ordered)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            storage,
            OutboxEventPublisher {
                published.add(it)
            },
            OutboxPublisherProperties(concurrency = 2, roomBatchSize = 3, batchBytes = 4 * MAX_EVENT_BYTES),
        )

        assertEquals(4, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals((listOf(first) + ordered.take(3)).toSet(), published.toSet())
        assertEquals(
            ordered.take(3),
            published.filter {
                it.room == room
            },
        )
        assertEquals(ordered.takeLast(2), storage.remaining())
    }

    @Test
    fun `bounded group prefixes complete while an unrelated room is blocked`() {
        val room = "group:test-${newId()}"
        val ordered = List(3) {
            outboxEvent(room).copy(groupPublicationOrder = it.toLong() + 1)
        }
        val slow = outboxEvent()
        val storage = MemoryOutbox(ordered + slow)
        val healthyCompleted = CountDownLatch(1)
        val slowStarted = CountDownLatch(1)
        val release = CountDownLatch(1)
        val repository = object : OutboxClaimRepository by storage {
            override fun complete(
                ids: Collection<EventId>,
                owner: String,
            ) {
                storage.complete(ids, owner)
                if (ordered[1].id in ids) {
                    healthyCompleted.countDown()
                }
            }
        }
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            repository,
            OutboxEventPublisher {
                if (it.id == slow.id) {
                    slowStarted.countDown()
                    check(release.await(5, TimeUnit.SECONDS))
                }
                published.add(it)
            },
            OutboxPublisherProperties(roomBatchSize = 2, batchBytes = 3 * MAX_EVENT_BYTES),
        )
        val batch = CompletableFuture.supplyAsync {
            service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO)
        }
        try {
            assertTrue(slowStarted.await(2, TimeUnit.SECONDS))
            assertTrue(healthyCompleted.await(2, TimeUnit.SECONDS))
            assertEquals(listOf(ordered[2], slow), storage.remaining())
        } finally {
            release.countDown()
        }
        assertEquals(3, batch.get(5, TimeUnit.SECONDS))
        assertEquals(
            ordered.take(2),
            published.filter {
                it.room == room
            },
        )
        assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `independent rooms publish concurrently`() {
        val rows = listOf(outboxEvent(), outboxEvent())
        val repository = MemoryOutbox(initial = rows)
        val started = CountDownLatch(2)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            outboxClaimRepository = repository,
            outboxEventPublisher = OutboxEventPublisher { message ->
                started.countDown()
                assertTrue(started.await(1, TimeUnit.SECONDS))
                published.add(message)
            },
        )

        assertEquals(2, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(rows.toSet(), published.toSet())
        assertTrue(repository.remaining().isEmpty())
    }

    @Test
    fun `events within each room publish in claim order`() {
        val room = "user:test-${newId()}"
        val ordered = List(8) {
            outboxEvent(targetRoom = room)
        }
        val rows = ordered.zip(
            List(8) {
                outboxEvent()
            },
        )
            .flatMap {
                listOf(it.first, it.second)
            }
        val repository = MemoryOutbox(initial = rows)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            outboxClaimRepository = repository,
            outboxEventPublisher = OutboxEventPublisher {
                published.add(it)
            },
        )

        assertEquals(rows.size, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(
            ordered,
            published.filter {
                it.room == room
            },
        )
        assertTrue(repository.remaining().isEmpty())
    }

    @Test
    fun `failure keeps the failed event and its room tail while completing successful publications`() {
        val first = outboxEvent().copy(groupPublicationOrder = 1)
        val failed = outboxEvent(targetRoom = first.room).copy(groupPublicationOrder = 2)
        val later = outboxEvent(targetRoom = first.room).copy(groupPublicationOrder = 3)
        val healthy = outboxEvent()
        val repository = MemoryOutbox(initial = listOf(first, failed, later, healthy))
        val attempted = ConcurrentLinkedQueue<OutboxMessage>()
        val metrics = SimpleMeterRegistry()
        val now = Instant.parse("2026-01-01T00:00:00Z")
        val service = publicationService(
            outboxClaimRepository = repository,
            outboxEventPublisher = OutboxEventPublisher { message ->
                attempted.add(message)
                if (message.id == failed.id) {
                    error("Publication failed")
                }
            },
            metrics = metrics,
            clock = Clock.fixed(now, ZoneOffset.UTC),
        )

        assertEquals(2, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(listOf(failed, later), repository.remaining())
        assertFalse(attempted.contains(later))
        val retries = repository.retries()
        assertEquals(setOf(failed.id, later.id), retries.keys)
        assertEquals(1, retries.values.toSet().size)
        val retryAt = retries.getValue(failed.id).toInstant()
        assertTrue(retryAt in now.plusMillis(1600)..now.plusMillis(2400), "retry at $retryAt")
        assertPhase(metrics, "release", "success")
        assertEquals(2.0, metrics.get("messenger.outbox.publish").tag("result", "success").counter().count())
        assertEquals(1.0, metrics.get("messenger.outbox.publish").tag("result", "failure").counter().count())
        assertBatch(metrics, "failed")
        assertPhase(metrics, "claim", "success")
        assertPhase(metrics, "publish", "failure")
        assertEquals(2.0, metrics.get("messenger.outbox.retained").tag("reason", "publish_failure").counter().count())
    }

    @Test
    fun `claim respects the event byte budget across batches`() {
        val rows = listOf(outboxEvent(), outboxEvent())
        val repository = MemoryOutbox(initial = rows)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            outboxClaimRepository = repository,
            outboxEventPublisher = OutboxEventPublisher {
                published.add(it)
            },
            properties = OutboxPublisherProperties(batchBytes = MAX_EVENT_BYTES),
        )

        assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(listOf(rows[1]), repository.remaining())
        assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(rows, published.toList())
        assertTrue(repository.remaining().isEmpty())
    }

    @Test
    fun `oversized UTF-8 payload is discarded without reaching the transport or blocking its group`() {
        val first = outboxEvent().copy(groupPublicationOrder = 1)
        val oversized = outboxEvent(targetRoom = first.room).copy(
            payload = "é".repeat(MAX_EVENT_BYTES / 2 + 1),
            groupPublicationOrder = 2,
        )
        val later = outboxEvent(targetRoom = first.room).copy(groupPublicationOrder = 3)
        val healthy = outboxEvent()
        val repository = MemoryOutbox(initial = listOf(first, oversized, later, healthy))
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val metrics = SimpleMeterRegistry()
        val service = publicationService(
            outboxClaimRepository = repository,
            outboxEventPublisher = OutboxEventPublisher {
                published.add(it)
            },
            metrics = metrics,
        )
        val path = Files.createTempFile("messenger-outbox-discard-", ".jfr")
        try {
            Recording()
                .use { recording ->
                    recording.enable("messenger.SendStage")
                    recording.start()
                    assertEquals(4, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
                    recording.stop()
                    recording.dump(path)
                }
            assertEquals(
                setOf(first, later, healthy)
                    .map {
                        it.id.value
                    }.toSet(),
                RecordingFile.readAllEvents(path)
                    .filter {
                        it.getString("stage") == "outbox_completed"
                    }
                    .map {
                        it.getString("eventId")
                    }.toSet(),
            )
        } finally {
            Files.deleteIfExists(path)
        }
        assertEquals(
            listOf(first, later),
            published.filter {
                it.room == first.room
            },
        )
        assertTrue(published.contains(healthy))
        assertFalse(published.contains(oversized))
        assertTrue(repository.remaining().isEmpty())
        assertTrue(repository.retries().isEmpty())
        assertEquals(1.0, metrics.get("messenger.outbox.discarded").tag("reason", "oversized").counter().count())
        assertEquals(0.0, metrics.get("messenger.outbox.publish").tag("result", "failure").counter().count())
        assertBatch(metrics, "work")
    }

    @Test
    fun `completion failure after a partial publish still releases the unpublished tail for retry`() {
        val first = outboxEvent().copy(groupPublicationOrder = 1)
        val failed = outboxEvent(targetRoom = first.room).copy(groupPublicationOrder = 2)
        val later = outboxEvent(targetRoom = first.room).copy(groupPublicationOrder = 3)
        val storage = MemoryOutbox(listOf(first, failed, later))
        val repository = object : OutboxClaimRepository by storage {
            override fun complete(
                ids: Collection<EventId>,
                owner: String,
            ) {
                error("Completion failed")
            }
        }
        val metrics = SimpleMeterRegistry()
        val now = Instant.parse("2026-01-01T00:00:00Z")
        val service = publicationService(
            outboxClaimRepository = repository,
            outboxEventPublisher = OutboxEventPublisher {
                if (it.id == failed.id) {
                    error("Publication failed")
                }
            },
            metrics = metrics,
            clock = Clock.fixed(now, ZoneOffset.UTC),
        )

        assertThrows(IllegalStateException::class.java) {
            service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO)
        }

        assertEquals(listOf(first, failed, later), storage.remaining())
        assertEquals(setOf(failed.id, later.id), storage.retries().keys)
        assertPhase(metrics, "complete", "failure")
        assertPhase(metrics, "release", "success")
    }

    @Test
    fun `a failed early release leaves rows leased and keeps the room failure`() {
        val failed = outboxEvent()
        val storage = MemoryOutbox(listOf(failed))
        val repository = object : OutboxClaimRepository by storage {
            override fun release(
                ids: Collection<EventId>,
                owner: String,
                leaseUntil: OffsetDateTime,
            ): Int = throw IllegalStateException("Release failed")
        }
        val metrics = SimpleMeterRegistry()
        val service = publicationService(
            outboxClaimRepository = repository,
            outboxEventPublisher = OutboxEventPublisher {
                error("Publication failed")
            },
            metrics = metrics,
        )

        assertEquals(0, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(listOf(failed), storage.remaining())
        assertTrue(storage.retries().isEmpty())
        assertPhase(metrics, "release", "failure")
        assertBatch(metrics, "failed")
        assertEquals(1.0, metrics.get("messenger.outbox.retained").tag("reason", "publish_failure").counter().count())
    }

    @Test
    fun `claims report their trigger and anchor fill and record joinable eligibility events`() {
        val room = "group:test-${newId()}"
        val created = OffsetDateTime.now()
        val group = List(3) { order ->
            outboxEvent(room).copy(groupPublicationOrder = order.toLong() + 1, createdAt = created)
        }
        val user = outboxEvent("user:test-${newId()}").copy(createdAt = created)
        val metrics = SimpleMeterRegistry()
        val service = publicationService(
            MemoryOutbox(group + user),
            OutboxEventPublisher {},
            OutboxPublisherProperties(concurrency = 2, roomBatchSize = 2),
            metrics,
        )
        val path = Files.createTempFile("messenger-outbox-claims-", ".jfr")
        try {
            Recording()
                .use { recording ->
                    listOf("messenger.OutboxClaim", "messenger.OutboxClaimedRow", "messenger.SendStage")
                        .forEach {
                            recording.enable(it)
                        }
                    recording.start()
                    assertEquals(3, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ofMillis(7)))
                    assertEquals(1, service.publishBatch(OutboxClaimTrigger.CONTINUED, Duration.ZERO))
                    assertEquals(0, service.publishBatch(OutboxClaimTrigger.POLL, Duration.ofSeconds(1)))
                    recording.stop()
                    recording.dump(path)
                }
            val events = RecordingFile.readAllEvents(path)
            val claims = events.filter {
                it.eventType.name == "messenger.OutboxClaim"
            }
                .sortedBy {
                    it.getLong("claimId")
                }
            assertEquals(
                listOf(
                    listOf("notified", "full", 2, 2, 3, Duration.ofMillis(7)),
                    listOf("continued", "partial", 1, 2, 1, Duration.ZERO),
                    listOf("poll", "empty", 0, 2, 0, Duration.ofSeconds(1)),
                ),
                claims.map {
                    listOf(
                        it.getString("trigger"),
                        it.getString("result"),
                        it.getInt("anchors"),
                        it.getInt("anchorLimit"),
                        it.getInt("rows"),
                        it.getDuration("idleWait"),
                    )
                },
            )
            val rows = events.filter {
                it.eventType.name == "messenger.OutboxClaimedRow"
            }
            assertEquals(
                setOf(
                    listOf(group[0].id.value, "anchor", room, 1L, 1),
                    listOf(user.id.value, "anchor", null, 0L, 1),
                    listOf(group[1].id.value, "tail", room, 2L, 1),
                    listOf(group[2].id.value, "anchor", room, 3L, 1),
                ),
                rows.map {
                    listOf(
                        it.getString("eventId"),
                        it.getString("role"),
                        it.getString("groupRoom"),
                        it.getLong("publicationOrder"),
                        it.getInt("attempt"),
                    )
                }.toSet(),
            )
            assertEquals(
                mapOf(group[0].id.value to 1L, user.id.value to 1L, group[1].id.value to 1L, group[2].id.value to 2L),
                rows.associate {
                    it.getString("eventId") to it.getLong("claimId")
                },
            )
            assertEquals(
                (group + user).map {
                    it.id.value
                }.toSet(),
                events.filter {
                    it.eventType.name == "messenger.SendStage" && it.getString("stage") == "outbox_completed"
                }
                    .map {
                        it.getString("eventId")
                    }.toSet(),
            )
        } finally {
            Files.deleteIfExists(path)
        }
        for ((trigger, result) in listOf("notified" to "full", "continued" to "partial", "poll" to "empty")) {
            assertEquals(1.0, metrics.get("messenger.outbox.claims").tags("trigger", trigger, "result", result).counter().count())
        }
        assertEquals(
            4L,
            metrics.find("messenger.outbox.claim.wait").tag("basis", "created").timers()
                .sumOf {
                    it.count()
                },
        )
    }

    @Test
    fun `a failed claim statement reports statement and rollback time and keeps the database error`() {
        val failure = IllegalStateException("Claim statement failed")
        val repository = object : OutboxClaimRepository by MemoryOutbox(emptyList()) {
            override fun claim(
                now: OffsetDateTime,
                limits: OutboxClaimLimits,
                owner: String,
                leaseUntil: OffsetDateTime,
            ): List<ClaimedOutboxMessage> {
                Thread.sleep(20)
                throw failure
            }
        }
        val metrics = object : SimpleMeterRegistry() {
            override fun newCounter(
                id: Meter.Id,
            ): Counter =
                if (id.name == "messenger.outbox.claims") {
                    object : Counter {
                        override fun increment(
                            amount: Double,
                        ) = error("Counter failed")

                        override fun count() = 0.0

                        override fun getId() = id
                    }
                } else {
                    super.newCounter(id)
                }
        }
        val manager = mock(PlatformTransactionManager::class.java)
        val status = mock(TransactionStatus::class.java)
        `when`(manager.getTransaction(any())).thenReturn(status)
        doAnswer {
            Thread.sleep(30)
        }.`when`(manager).rollback(status)
        val service = publicationService(
            repository,
            OutboxEventPublisher {
                error("No event expected")
            },
            metrics = metrics,
            tx = TransactionTemplate(manager),
        )
        val path = Files.createTempFile("messenger-outbox-claim-failure-", ".jfr")
        try {
            Recording()
                .use { recording ->
                    recording.enable("messenger.OutboxClaim")
                    recording.start()
                    assertEquals(
                        failure,
                        assertThrows(IllegalStateException::class.java) {
                            service.publishBatch(OutboxClaimTrigger.POLL, Duration.ZERO)
                        },
                    )
                    recording.stop()
                    recording.dump(path)
                }
            val claim = RecordingFile.readAllEvents(path)
                .single {
                    it.eventType.name == "messenger.OutboxClaim"
                }
            assertEquals("failed", claim.getString("result"))
            assertTrue(claim.getDuration("statements") >= Duration.ofMillis(20))
            assertTrue(claim.getDuration("commit") >= Duration.ofMillis(30))
        } finally {
            Files.deleteIfExists(path)
        }
    }

    @Test
    fun `a failing claim counter leaves committed claims to publish and complete`() {
        val row = outboxEvent()
        val storage = MemoryOutbox(listOf(row))
        val metrics = object : SimpleMeterRegistry() {
            override fun newCounter(
                id: Meter.Id,
            ): Counter =
                if (id.name == "messenger.outbox.claims") {
                    object : Counter {
                        override fun increment(
                            amount: Double,
                        ) = error("Counter failed")

                        override fun count() = 0.0

                        override fun getId() = id
                    }
                } else {
                    super.newCounter(id)
                }
        }
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            storage,
            OutboxEventPublisher {
                published.add(it)
            },
            metrics = metrics,
        )

        assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(listOf(row), published.toList())
        assertTrue(storage.remaining().isEmpty())
    }

    @Test
    fun `empty polling records a separate batch and claim observation`() {
        val metrics = SimpleMeterRegistry()
        val service = publicationService(
            MemoryOutbox(emptyList()),
            OutboxEventPublisher {
                error("No event expected")
            },
            metrics = metrics,
        )

        assertEquals(0, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertBatch(metrics, "empty")
        assertPhase(metrics, "claim", "success")
        assertEquals(
            0L,
            metrics.find("messenger.outbox.stage").tag("phase", "publish").timers()
                .sumOf {
                    it.count()
                },
        )
    }

    @Test
    fun `claim wait ends when the claim statements start, after connection acquisition and before commit`() {
        val start = Instant.parse("2026-11-03T12:00:00Z")
        var current = start
        val clock = object : Clock() {
            override fun getZone() = ZoneOffset.UTC

            override fun withZone(
                zone: java.time.ZoneId?,
            ) = this

            override fun instant() = current
        }
        val manager = mock(PlatformTransactionManager::class.java)
        val status = mock(TransactionStatus::class.java)
        `when`(manager.getTransaction(any()))
            .thenAnswer {
                current = current.plusSeconds(2)
                status
            }
        doAnswer {
            current = current.plusSeconds(5)
        }.`when`(manager).commit(status)
        val row = outboxEvent("user:test-${newId()}").copy(createdAt = start.minusSeconds(1).atOffset(ZoneOffset.UTC))
        val metrics = SimpleMeterRegistry()
        val service =
            publicationService(
                MemoryOutbox(listOf(row)),
                OutboxEventPublisher {
                },
                metrics = metrics,
                tx = TransactionTemplate(manager),
                clock = clock,
            )

        assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))

        val wait = metrics.get("messenger.outbox.claim.wait").tags("basis", "created", "room_kind", "user").timer()
        assertEquals(1L, wait.count())
        assertEquals(3.0, wait.totalTime(TimeUnit.SECONDS))
    }

    @Test
    fun `completed work has its own batch and phase observations`() {
        val row = outboxEvent()
        val storage = MemoryOutbox(listOf(row))
        val metrics = SimpleMeterRegistry()
        val service = publicationService(storage, OutboxEventPublisher {}, metrics = metrics)

        assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertTrue(storage.remaining().isEmpty())
        assertBatch(metrics, "work")
        for (phase in listOf("claim", "publish", "complete")) assertPhase(metrics, phase, "success")
    }

    @Test
    fun `publication age uses persisted row creation time before each transport attempt`() {
        val clock = Clock.fixed(Instant.parse("2026-11-03T12:00:00Z"), ZoneOffset.UTC)
        val now = OffsetDateTime.now(clock)
        val rows = listOf(
            outboxEvent("group:test").copy(createdAt = now.minusNanos(125_000_000)),
            outboxEvent("user:test").copy(createdAt = now),
        )
        val metrics = SimpleMeterRegistry()
        val storage = MemoryOutbox(rows)
        val service = publicationService(
            storage,
            OutboxEventPublisher { row ->
                val kind = if (row.room == "group:test") {
                    "group"
                } else {
                    "user"
                }
                val age = metrics.get("messenger.outbox.publication.age").tag("room_kind", kind).timer()
                assertEquals(1L, age.count())
                assertEquals(
                    if (kind == "group") {
                        125.0
                    } else {
                        0.0
                    },
                    age.totalTime(TimeUnit.MILLISECONDS),
                )
                assertEquals(
                    listOf(1.0, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1000.0, 2500.0, 5000.0, 10000.0),
                    age.takeSnapshot().histogramCounts()
                        .map {
                            it.bucket(TimeUnit.MILLISECONDS)
                        },
                )
            },
            metrics = metrics,
            clock = clock,
        )

        assertEquals(2, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertTrue(storage.remaining().isEmpty())
        assertEquals(2, metrics.find("messenger.outbox.publication.age").timers().size)
        assertEquals(
            0.0,
            metrics.find("messenger.outbox.publication.age.invalid").counters()
                .sumOf {
                    it.count()
                },
        )
    }

    @Test
    fun `missing and future row timestamps skip age samples while publications complete`() {
        val clock = Clock.fixed(Instant.parse("2026-11-03T12:00:00Z"), ZoneOffset.UTC)
        val rows = listOf(
            outboxEvent("group:test"),
            outboxEvent("user:test").copy(createdAt = OffsetDateTime.now(clock).plusNanos(1)),
        )
        val metrics = SimpleMeterRegistry()
        val storage = MemoryOutbox(rows)
        val published = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            storage,
            OutboxEventPublisher {
                published.add(it)
            },
            metrics = metrics,
            clock = clock,
        )

        assertEquals(2, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(rows.toSet(), published.toSet())
        assertTrue(storage.remaining().isEmpty())
        assertEquals(
            0L,
            metrics.find("messenger.outbox.publication.age").timers()
                .sumOf {
                    it.count()
                },
        )
        assertEquals(
            1.0,
            metrics.get("messenger.outbox.publication.age.invalid").tags("room_kind", "group", "reason", "missing").counter().count(),
        )
        assertEquals(
            1.0,
            metrics.get("messenger.outbox.publication.age.invalid").tags("room_kind", "user", "reason", "future").counter().count(),
        )
    }

    @Test
    fun `age meters are registered before publication and reused for each attempt`() {
        for (createdAt in listOf(OffsetDateTime.parse("2026-11-03T11:59:59Z"), null)) {
            val row = outboxEvent().copy(createdAt = createdAt)
            val storage = MemoryOutbox(listOf(row))
            val metrics = SimpleMeterRegistry()
            val service = publicationService(
                storage,
                OutboxEventPublisher {},
                metrics = metrics,
                clock = Clock.fixed(Instant.parse("2026-11-03T12:00:00Z"), ZoneOffset.UTC),
            )

            metrics.config().meterFilter(object : MeterFilter {
                override fun accept(
                    id: Meter.Id,
                ): MeterFilterReply {
                    if (id.name.startsWith("messenger.outbox.publication.age")) {
                        error("Age metric registration failed")
                    }
                    return MeterFilterReply.NEUTRAL
                }
            })
            assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
            assertTrue(storage.remaining().isEmpty())
            assertEquals(1.0, metrics.get("messenger.outbox.publish").tag("result", "success").counter().count())
        }
    }

    @Test
    fun `completion failure counts confirmed publications still pending for retry`() {
        val row = outboxEvent()
        val storage = MemoryOutbox(listOf(row))
        val repository = object : OutboxClaimRepository by storage {
            override fun complete(
                ids: Collection<EventId>,
                owner: String,
            ) {
                error("Completion failed")
            }
        }
        val metrics = SimpleMeterRegistry()
        val service = publicationService(repository, OutboxEventPublisher {}, metrics = metrics)

        assertEquals(
            "Completion failed",
            assertThrows(IllegalStateException::class.java) {
                service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO)
            }.message,
        )
        assertEquals(listOf(row), storage.remaining())
        assertBatch(metrics, "failed")
        assertPhase(metrics, "publish", "success")
        assertPhase(metrics, "complete", "failure")
        assertEquals(1.0, metrics.get("messenger.outbox.publish").tag("result", "success").counter().count())
        assertEquals(1.0, metrics.get("messenger.outbox.retained").tag("reason", "complete_failure").counter().count())
    }

    @Test
    fun `lease work deadline counts unattempted rows without publishing them`() {
        val first = outboxEvent().copy(groupPublicationOrder = 1)
        val second = outboxEvent(first.room).copy(groupPublicationOrder = 2)
        val storage = MemoryOutbox(listOf(first, second))
        val metrics = SimpleMeterRegistry()
        val attempted = ConcurrentLinkedQueue<OutboxMessage>()
        val service = publicationService(
            storage,
            OutboxEventPublisher {
                attempted.add(it)
                Thread.sleep(2100)
            },
            OutboxPublisherProperties(lease = Duration.ofSeconds(5), publishTimeout = Duration.ofSeconds(1)),
            metrics,
        )

        assertEquals(1, service.publishBatch(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
        assertEquals(listOf(first), attempted.toList())
        assertEquals(listOf(second), storage.remaining())
        assertBatch(metrics, "work")
        assertPhase(metrics, "publish", "deadline")
        assertEquals(1.0, metrics.get("messenger.outbox.retained").tag("reason", "deadline").counter().count())
    }

    private fun assertBatch(
        metrics: SimpleMeterRegistry,
        outcome: String,
    ) {
        assertEquals(1L, metrics.get("messenger.outbox.batch").tag("outcome", outcome).timer().count())
        assertEquals(
            1L,
            metrics.find("messenger.outbox.batch").timers()
                .sumOf {
                    it.count()
                },
        )
    }

    private fun assertPhase(
        metrics: SimpleMeterRegistry,
        phase: String,
        outcome: String,
    ) {
        assertEquals(1L, metrics.get("messenger.outbox.stage").tags("phase", phase, "outcome", outcome).timer().count())
    }

    private fun publicationService(
        outboxClaimRepository: OutboxClaimRepository,
        outboxEventPublisher: OutboxEventPublisher,
        properties: OutboxPublisherProperties = OutboxPublisherProperties(),
        metrics: SimpleMeterRegistry = SimpleMeterRegistry(),
        tx: TransactionTemplate = outboxTransactions(),
        clock: Clock = Clock.systemUTC(),
    ): SynchronousPublication =
        SynchronousPublication(
            OutboxPublicationService(
                outboxClaimRepository = outboxClaimRepository,
                tx = tx,
                outboxEventPublisher = outboxEventPublisher,
                metrics = OutboxMetrics(metrics, clock),
                clock = clock,
                properties = properties,
            ),
            properties,
        )
}
