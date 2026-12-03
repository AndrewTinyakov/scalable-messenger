package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.database.PostgresStatements
import com.andrewtinyakov.messenger.infrastructure.outbox.OUTBOX_WAKEUP_CHANNEL
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.jooq.impl.DSL
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.mockito.Mockito.anyInt
import org.mockito.Mockito.mock
import org.mockito.Mockito.mockingDetails
import org.mockito.Mockito.never
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`
import org.postgresql.PGNotification
import java.sql.SQLException
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class OutboxPublicationWorkerTests {
    @Test
    fun `a timed out stop retains its claim loop until it exits`() {
        val publication = mock(OutboxPublicationService::class.java)
        val claims = AtomicInteger()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        `when`(publication.publishBatch()).thenAnswer {
            if (claims.incrementAndGet() == 1) {
                entered.countDown()
                while (release.count > 0) {
                    try {
                        release.await()
                    } catch (_: InterruptedException) {
                        continue
                    }
                }
            }
            0
        }
        val publisher = OutboxPublicationWorker(
            { throw SQLException("listen unavailable") },
            publication,
            OutboxPublisherProperties(pollInterval = Duration.ofSeconds(5), workerJoinTimeout = Duration.ofMillis(10)),
        )
        publisher.start()
        try {
            assertTrue(entered.await(1, TimeUnit.SECONDS))
            publisher.stop()
            publisher.start()
            Thread.sleep(100)
            assertEquals(1, claims.get())
        } finally {
            release.countDown()
            publisher.stop()
        }
    }

    @Test
    fun `repeated readiness events keep one claim loop and one listener and stop allows a fresh worker`() {
        val listen = MockListenConnection()
        val connections = AtomicInteger()
        val connected = CountDownLatch(1)
        val duplicate = CountDownLatch(1)
        val release = CountDownLatch(1)
        `when`(listen.postgres.getNotifications(100)).thenAnswer {
            check(release.await(5, TimeUnit.SECONDS))
            emptyArray<PGNotification>()
        }
        `when`(listen.connection.isValid(anyInt())).thenReturn(true)
        val publication = mock(OutboxPublicationService::class.java)
        val publisher = OutboxPublicationWorker(
            {
                if (connections.incrementAndGet() == 1) connected.countDown() else duplicate.countDown()
                listen.connection
            },
            publication,
            OutboxPublisherProperties(pollInterval = Duration.ofMillis(100)),
        )
        publisher.start()
        try {
            assertTrue(connected.await(1, TimeUnit.SECONDS))
            publisher.start()
            assertFalse(duplicate.await(200, TimeUnit.MILLISECONDS))
        } finally {
            release.countDown()
            publisher.stop()
        }
        assertEquals(1, connections.get())
        verify(listen.connection).close()
        publisher.start()
        try {
            assertTrue(duplicate.await(1, TimeUnit.SECONDS))
        } finally {
            publisher.stop()
        }
        assertEquals(2, connections.get())
    }

    @Test
    fun `claims keep the poll interval while the listen connection cannot open`() {
        val publication = mock(OutboxPublicationService::class.java)
        val claims = CountDownLatch(5)
        val opens = AtomicInteger()
        `when`(publication.publishBatch()).thenAnswer {
            claims.countDown()
            0
        }
        val publisher = OutboxPublicationWorker(
            {
                opens.incrementAndGet()
                throw SQLException("direct PostgreSQL unavailable")
            },
            publication,
            OutboxPublisherProperties(pollInterval = Duration.ofMillis(100)),
        )
        publisher.start()
        try {
            assertTrue(claims.await(2, TimeUnit.SECONDS))
            assertTrue(opens.get() >= 2)
        } finally {
            publisher.stop()
        }
    }

    @Test
    fun `claims keep the poll interval while the listen connection hangs and stop is not held by it`() {
        val publication = mock(OutboxPublicationService::class.java)
        val claims = CountDownLatch(5)
        val opening = CountDownLatch(1)
        val release = CountDownLatch(1)
        `when`(publication.publishBatch()).thenAnswer {
            claims.countDown()
            0
        }
        val publisher = OutboxPublicationWorker(
            {
                opening.countDown()
                while (release.count > 0) {
                    try {
                        release.await()
                    } catch (_: InterruptedException) {
                        continue
                    }
                }
                throw SQLException("connect timed out")
            },
            publication,
            OutboxPublisherProperties(pollInterval = Duration.ofMillis(100), workerJoinTimeout = Duration.ofMillis(200)),
        )
        publisher.start()
        try {
            assertTrue(opening.await(1, TimeUnit.SECONDS))
            assertTrue(claims.await(2, TimeUnit.SECONDS))
            val stopping = System.nanoTime()
            publisher.stop()
            assertTrue(Duration.ofNanos(System.nanoTime() - stopping) < Duration.ofSeconds(1))
            val claimsAfterStop = mockingDetails(publication).invocations.size
            Thread.sleep(300)
            assertEquals(claimsAfterStop, mockingDetails(publication).invocations.size)
        } finally {
            release.countDown()
        }
    }

    @Test
    fun `failing claims keep the healthy listen connection open`() {
        val listen = MockListenConnection()
        val publication = mock(OutboxPublicationService::class.java)
        val failures = CountDownLatch(3)
        val opens = AtomicInteger()
        `when`(listen.postgres.getNotifications(100)).thenAnswer {
            Thread.sleep(100)
            emptyArray<PGNotification>()
        }
        `when`(listen.connection.isValid(anyInt())).thenReturn(true)
        `when`(publication.publishBatch()).thenAnswer {
            failures.countDown()
            throw SQLException("PgBouncer unavailable")
        }
        val publisher = OutboxPublicationWorker(
            {
                opens.incrementAndGet()
                listen.connection
            },
            publication,
            OutboxPublisherProperties(pollInterval = Duration.ofMillis(100)),
        )
        publisher.start()
        try {
            assertTrue(failures.await(2, TimeUnit.SECONDS))
            assertEquals(1, opens.get())
            verify(listen.connection, never()).close()
        } finally {
            publisher.stop()
        }
        verify(listen.connection).close()
    }

    @Test
    fun `a notification arriving during a claim wakes the next claim before the poll interval`() {
        val listen = MockListenConnection()
        val publication = mock(OutboxPublicationService::class.java)
        val reads = AtomicInteger()
        val claims = AtomicInteger()
        val listening = CountDownLatch(1)
        val notify = CountDownLatch(1)
        val delivered = CountDownLatch(1)
        val nextClaim = CountDownLatch(1)
        val release = CountDownLatch(1)
        `when`(listen.postgres.getNotifications(5000)).thenAnswer {
            when (reads.incrementAndGet()) {
                1 -> {
                    listening.countDown()
                    check(notify.await(5, TimeUnit.SECONDS))
                    arrayOf(mock(PGNotification::class.java))
                }

                else -> {
                    delivered.countDown()
                    check(release.await(5, TimeUnit.SECONDS))
                    emptyArray<PGNotification>()
                }
            }
        }
        `when`(listen.connection.isValid(anyInt())).thenReturn(true)
        `when`(publication.publishBatch()).thenAnswer {
            when (claims.incrementAndGet()) {
                1 -> {
                    check(listening.await(5, TimeUnit.SECONDS))
                }

                2 -> {
                    notify.countDown()
                    check(delivered.await(5, TimeUnit.SECONDS))
                }

                else -> {
                    nextClaim.countDown()
                }
            }
            0
        }
        val publisher = OutboxPublicationWorker(
            { listen.connection },
            publication,
            OutboxPublisherProperties(pollInterval = Duration.ofSeconds(5)),
        )
        publisher.start()
        try {
            assertTrue(nextClaim.await(1, TimeUnit.SECONDS))
        } finally {
            release.countDown()
            publisher.stop()
        }
        val execution = mockingDetails(listen.statement).invocations.single { it.method.name == "execute" }
        assertEquals(PostgresStatements.render(PostgresStatements.listen(DSL.name(OUTBOX_WAKEUP_CHANNEL))), execution.arguments.single())
    }

    @Test
    fun `an unresponsive listen connection is replaced and listens again`() {
        val unresponsive = MockListenConnection()
        val healthy = MockListenConnection()
        val opens = AtomicInteger()
        val relistened = CountDownLatch(1)
        val release = CountDownLatch(1)
        `when`(unresponsive.postgres.getNotifications(100)).thenReturn(emptyArray())
        `when`(unresponsive.connection.isValid(anyInt())).thenReturn(false)
        `when`(healthy.postgres.getNotifications(100)).thenAnswer {
            relistened.countDown()
            check(release.await(5, TimeUnit.SECONDS))
            emptyArray<PGNotification>()
        }
        `when`(healthy.connection.isValid(anyInt())).thenReturn(true)
        val publisher = OutboxPublicationWorker(
            { if (opens.incrementAndGet() == 1) unresponsive.connection else healthy.connection },
            mock(OutboxPublicationService::class.java),
            OutboxPublisherProperties(pollInterval = Duration.ofMillis(100)),
        )
        publisher.start()
        try {
            assertTrue(relistened.await(2, TimeUnit.SECONDS))
            verify(unresponsive.connection).close()
            assertEquals(
                listOf(PostgresStatements.render(PostgresStatements.listen(DSL.name(OUTBOX_WAKEUP_CHANNEL)))),
                mockingDetails(healthy.statement).invocations.filter { it.method.name == "execute" }.map { it.arguments.single() },
            )
        } finally {
            release.countDown()
            publisher.stop()
        }
        assertEquals(2, opens.get())
    }
}
