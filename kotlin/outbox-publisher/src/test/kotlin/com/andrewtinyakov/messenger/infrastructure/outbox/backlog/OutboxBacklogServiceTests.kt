package com.andrewtinyakov.messenger.infrastructure.outbox.backlog

import com.andrewtinyakov.messenger.infrastructure.outbox.MemoryOutbox
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimRepository
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import io.micrometer.core.instrument.Counter
import io.micrometer.core.instrument.Meter
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.Clock
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset

class OutboxBacklogServiceTests {
    private val now = Instant.parse("2026-11-03T12:00:00Z")
    private val clock = Clock.fixed(now, ZoneOffset.UTC)
    private val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)

    @Test
    fun `a failed state sample keeps the backlog sample healthy`() {
        val repository = object : OutboxClaimRepository by MemoryOutbox(emptyList()) {
            override fun backlog() = OutboxBacklog(pending = 4, oldestCreatedAt = now.minusSeconds(30).atOffset(ZoneOffset.UTC))

            override fun oldestRowStates(
                now: OffsetDateTime,
                window: Int,
            ): OutboxRowStates = error("State query failed")
        }

        OutboxBacklogService(repository, OutboxMetrics(registry, clock), clock).sampleBacklog()

        assertScraped(
            "messenger_outbox_pending 4.0",
            "messenger_outbox_oldest_age_seconds 30.0",
            "messenger_outbox_backlog_sample_healthy 1.0",
            "messenger_outbox_backlog_sample_failures_total 0.0",
            "messenger_outbox_backlog_state_sample_failures_total 1.0",
        )
    }

    @Test
    fun `a failed backlog count still samples claim states`() {
        val repository = object : OutboxClaimRepository by MemoryOutbox(emptyList()) {
            override fun backlog(): OutboxBacklog = error("Count failed")

            override fun oldestRowStates(
                now: OffsetDateTime,
                window: Int,
            ) =
                OutboxRowStates(mapOf(OutboxRowState.BLOCKED to 2L), mapOf(OutboxRowState.BLOCKED to now.minusSeconds(8)), window)
        }

        OutboxBacklogService(repository, OutboxMetrics(registry, clock), clock).sampleBacklog()

        assertScraped(
            "messenger_outbox_backlog_sample_healthy 0.0",
            "messenger_outbox_backlog_sample_failures_total 1.0",
            "messenger_outbox_backlog_state_rows{state=\"blocked\"} 2.0",
            "messenger_outbox_backlog_state_oldest_age_seconds{state=\"blocked\"} 8.0",
            "messenger_outbox_backlog_state_sample_failures_total 0.0",
        )
    }

    @Test
    fun `throwing failure counters leave both samples running`() {
        val counters = object : SimpleMeterRegistry() {
            override fun newCounter(
                id: Meter.Id,
            ): Counter =
                if (id.name.endsWith("sample.failures")) {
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
        val failingStates = object : OutboxClaimRepository by MemoryOutbox(emptyList()) {
            override fun backlog(): OutboxBacklog = error("Count failed")

            override fun oldestRowStates(
                now: OffsetDateTime,
                window: Int,
            ) = OutboxRowStates(
                mapOf(OutboxRowState.LEASED to 3L),
                emptyMap(),
                window,
            )
        }
        val metrics = OutboxMetrics(counters, clock)
        metrics.backlogSampled(1, null)
        assertEquals(1.0, counters.get("messenger.outbox.backlog.sample.healthy").gauge().value())

        OutboxBacklogService(failingStates, metrics, clock).sampleBacklog()
        val failingBoth = object : OutboxClaimRepository by failingStates {
            override fun oldestRowStates(
                now: OffsetDateTime,
                window: Int,
            ): OutboxRowStates = error("State query failed")
        }
        OutboxBacklogService(failingBoth, metrics, clock).sampleBacklog()

        assertEquals(0.0, counters.get("messenger.outbox.backlog.sample.healthy").gauge().value())
        assertEquals(3.0, counters.get("messenger.outbox.backlog.state.rows").tag("state", "leased").gauge().value())
    }

    private fun assertScraped(
        vararg samples: String,
    ) {
        val lines = registry.scrape().lineSequence().toSet()
        samples.forEach { sample ->
            assertTrue(sample in lines, "missing $sample")
        }
    }
}
