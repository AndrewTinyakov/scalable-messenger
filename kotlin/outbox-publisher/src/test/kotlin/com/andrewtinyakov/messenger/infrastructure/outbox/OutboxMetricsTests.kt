package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowState
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxRowStates
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxBatchOutcome
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxDiscardReason
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxPublicationOutcome
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxRetentionReason
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStage
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStageOutcome
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.`when`
import java.time.Clock
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.util.concurrent.TimeUnit

class OutboxMetricsTests {
    private val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
    private val clock = mock(Clock::class.java)
    private val now = Instant.parse("2026-11-03T12:00:00Z")
    private val metrics = OutboxMetrics(registry, clock)

    init {
        `when`(clock.instant()).thenReturn(now)
    }

    @Test
    fun `all closed label combinations are exposed before the first event`() {
        assertScraped(
            "messenger_outbox_pending 0.0",
            "messenger_outbox_oldest_age_seconds 0.0",
            "messenger_outbox_backlog_sample_healthy 0.0",
            "messenger_outbox_backlog_sample_failures_total 0.0",
            "messenger_outbox_claimed_total 0.0",
            "messenger_outbox_publish_total{result=\"success\"} 0.0",
            "messenger_outbox_publish_total{result=\"failure\"} 0.0",
        )
        for (outcome in listOf("empty", "work", "failed")) {
            assertScraped("messenger_outbox_batch_seconds_count{outcome=\"$outcome\"} 0")
        }
        for (reason in listOf("complete_failure", "interrupted", "deadline", "publish_failure")) {
            assertScraped("messenger_outbox_retained_total{reason=\"$reason\"} 0.0")
        }
        assertScraped("messenger_outbox_discarded_total{reason=\"oversized\"} 0.0")
        for (outcome in listOf("success", "failure")) {
            assertScraped("messenger_outbox_publication_seconds_count{outcome=\"$outcome\"} 0")
        }
        for (phase in listOf("claim", "hydrate", "publish", "complete", "release")) {
            val outcomes = if (phase == "publish") {
                listOf("success", "failure", "deadline", "cancelled")
            } else {
                listOf("success", "failure")
            }
            for (outcome in outcomes) {
                assertScraped("messenger_outbox_stage_seconds_count{outcome=\"$outcome\",phase=\"$phase\"} 0")
            }
        }
        for (room in listOf("group", "user")) {
            assertScraped("messenger_outbox_publication_age_seconds_count{room_kind=\"$room\"} 0")
            for (reason in listOf("missing", "future")) {
                assertScraped("messenger_outbox_publication_age_invalid_total{reason=\"$reason\",room_kind=\"$room\"} 0.0")
            }
        }
        for (trigger in listOf("started", "notified", "poll", "continued", "retry")) {
            for (result in listOf("empty", "partial", "full", "failed")) {
                assertScraped("messenger_outbox_claims_total{result=\"$result\",trigger=\"$trigger\"} 0.0")
            }
        }
        for (room in listOf("group", "user")) {
            for (basis in listOf("created", "lease_expiry")) {
                assertScraped(
                    "messenger_outbox_claim_wait_seconds_count{basis=\"$basis\",room_kind=\"$room\"} 0",
                    "messenger_outbox_claim_wait_invalid_total{basis=\"$basis\",room_kind=\"$room\"} 0.0",
                )
            }
        }
        for (state in listOf("claimable", "leased", "blocked")) {
            assertScraped(
                "messenger_outbox_backlog_state_rows{state=\"$state\"} 0.0",
                "messenger_outbox_backlog_state_oldest_age_seconds{state=\"$state\"} 0.0",
            )
        }
        assertScraped("messenger_outbox_backlog_state_truncated 0.0")
        assertTrue(
            registry.meters.all {
                !it.id.description.isNullOrBlank()
            },
        )
    }

    @Test
    fun `claim wait starts retries at lease expiry and first attempts at creation`() {
        val claimStart = OffsetDateTime.ofInstant(now, ZoneOffset.UTC)
        val group = outboxEvent("group:test").copy(createdAt = claimStart.minusSeconds(10))
        val user = outboxEvent("user:test").copy(createdAt = claimStart.minusNanos(40_000_000))
        metrics.claimWaited(ClaimedOutboxMessage(group, attempt = 2, previousLeaseUntil = claimStart.minusNanos(300_000_000)), claimStart)
        metrics.claimWaited(ClaimedOutboxMessage(group, attempt = 1, previousLeaseUntil = null), claimStart)
        metrics.claimWaited(ClaimedOutboxMessage(user, attempt = 1, previousLeaseUntil = null), claimStart)
        metrics.claimWaited(ClaimedOutboxMessage(user.copy(createdAt = null), attempt = 1, previousLeaseUntil = null), claimStart)
        metrics.claimWaited(ClaimedOutboxMessage(user, attempt = 3, previousLeaseUntil = claimStart.plusSeconds(1)), claimStart)

        assertScraped(
            "messenger_outbox_claim_wait_seconds_count{basis=\"lease_expiry\",room_kind=\"group\"} 1",
            "messenger_outbox_claim_wait_seconds_sum{basis=\"lease_expiry\",room_kind=\"group\"} 0.3",
            "messenger_outbox_claim_wait_seconds_count{basis=\"created\",room_kind=\"group\"} 1",
            "messenger_outbox_claim_wait_seconds_sum{basis=\"created\",room_kind=\"group\"} 10.0",
            "messenger_outbox_claim_wait_seconds_bucket{basis=\"created\",room_kind=\"user\",le=\"0.025\"} 0",
            "messenger_outbox_claim_wait_seconds_bucket{basis=\"created\",room_kind=\"user\",le=\"0.05\"} 1",
            "messenger_outbox_claim_wait_invalid_total{basis=\"created\",room_kind=\"user\"} 1.0",
            "messenger_outbox_claim_wait_invalid_total{basis=\"lease_expiry\",room_kind=\"user\"} 1.0",
        )
    }

    @Test
    fun `claim state gauges age between samples and report a truncated window`() {
        metrics.rowStatesSampled(
            OutboxRowStates(
                rows = mapOf(OutboxRowState.CLAIMABLE to 3, OutboxRowState.BLOCKED to 2),
                oldestCreatedAt = mapOf(
                    OutboxRowState.CLAIMABLE to now.minusSeconds(4).atOffset(ZoneOffset.UTC),
                    OutboxRowState.BLOCKED to now.minusSeconds(9).atOffset(ZoneOffset.UTC),
                ),
                window = 5,
            ),
        )
        `when`(clock.instant()).thenReturn(now.plusSeconds(2))
        assertScraped(
            "messenger_outbox_backlog_state_rows{state=\"claimable\"} 3.0",
            "messenger_outbox_backlog_state_rows{state=\"blocked\"} 2.0",
            "messenger_outbox_backlog_state_rows{state=\"leased\"} 0.0",
            "messenger_outbox_backlog_state_oldest_age_seconds{state=\"claimable\"} 6.0",
            "messenger_outbox_backlog_state_oldest_age_seconds{state=\"blocked\"} 11.0",
            "messenger_outbox_backlog_state_oldest_age_seconds{state=\"leased\"} 0.0",
            "messenger_outbox_backlog_state_truncated 1.0",
        )
        metrics.rowStatesSampled(OutboxRowStates(mapOf(OutboxRowState.LEASED to 1), emptyMap(), window = 5))
        assertScraped(
            "messenger_outbox_backlog_state_rows{state=\"claimable\"} 0.0",
            "messenger_outbox_backlog_state_oldest_age_seconds{state=\"claimable\"} 0.0",
            "messenger_outbox_backlog_state_truncated 0.0",
        )
    }

    @Test
    fun `backlog ages between samples and failures retain the last known backlog`() {
        metrics.backlogSampled(7, now.minusSeconds(90).atOffset(ZoneOffset.UTC))
        assertScraped(
            "messenger_outbox_pending 7.0",
            "messenger_outbox_oldest_age_seconds 90.0",
            "messenger_outbox_backlog_sample_healthy 1.0",
        )
        `when`(clock.instant()).thenReturn(now.plusSeconds(5))
        metrics.backlogSampleFailed()
        assertScraped(
            "messenger_outbox_pending 7.0",
            "messenger_outbox_oldest_age_seconds 95.0",
            "messenger_outbox_backlog_sample_healthy 0.0",
            "messenger_outbox_backlog_sample_failures_total 1.0",
        )
        metrics.backlogSampled(1, now.plusSeconds(20).atOffset(ZoneOffset.UTC))
        assertScraped("messenger_outbox_oldest_age_seconds 0.0")
        metrics.backlogSampled(0, null)
        assertScraped(
            "messenger_outbox_pending 0.0",
            "messenger_outbox_oldest_age_seconds 0.0",
            "messenger_outbox_backlog_sample_healthy 1.0",
        )
    }

    @Test
    fun `publication records counts retention batches and stage outcomes`() {
        metrics.claimed(5)
        metrics.published()
        metrics.publicationFinished(metrics.started(), OutboxPublicationOutcome.SUCCESS)
        metrics.publishFailed()
        metrics.publicationFinished(metrics.started(), OutboxPublicationOutcome.FAILURE)
        for (reason in OutboxRetentionReason.entries) metrics.retained(reason, 3)
        metrics.discarded(OutboxDiscardReason.OVERSIZED)
        for (outcome in OutboxBatchOutcome.entries) metrics.batchFinished(metrics.started(), outcome)
        for (stage in OutboxStage.entries) {
            val outcomes = when (stage) {
                OutboxStage.PUBLISH -> OutboxStageOutcome.entries
                else -> listOf(OutboxStageOutcome.SUCCESS, OutboxStageOutcome.FAILURE)
            }
            for (outcome in outcomes) metrics.stageFinished(metrics.started(), stage, outcome)
        }
        assertScraped(
            "messenger_outbox_claimed_total 5.0",
            "messenger_outbox_publish_total{result=\"success\"} 1.0",
            "messenger_outbox_publish_total{result=\"failure\"} 1.0",
            "messenger_outbox_publication_seconds_count{outcome=\"success\"} 1",
            "messenger_outbox_publication_seconds_count{outcome=\"failure\"} 1",
            "messenger_outbox_stage_seconds_count{outcome=\"deadline\",phase=\"publish\"} 1",
            "messenger_outbox_stage_seconds_count{outcome=\"cancelled\",phase=\"publish\"} 1",
            "messenger_outbox_stage_seconds_count{outcome=\"failure\",phase=\"release\"} 1",
            "messenger_outbox_discarded_total{reason=\"oversized\"} 1.0",
        )
        for (outcome in listOf("empty", "work", "failed")) {
            assertScraped("messenger_outbox_batch_seconds_count{outcome=\"$outcome\"} 1")
        }
        for (reason in listOf("complete_failure", "interrupted", "deadline", "publish_failure")) {
            assertScraped("messenger_outbox_retained_total{reason=\"$reason\"} 3.0")
        }
        val histogram = registry.get("messenger.outbox.publication").tag("outcome", "success").timer().takeSnapshot().histogramCounts()
        assertEquals(1.0, histogram.first().bucket(TimeUnit.MILLISECONDS))
        assertEquals(120000.0, histogram.last().bucket(TimeUnit.MILLISECONDS))
        assertEquals(
            histogram.map {
                it.bucket()
            },
            registry.get("messenger.outbox.stage").tags("phase", "claim", "outcome", "success")
                .timer().takeSnapshot().histogramCounts()
                .map {
                    it.bucket()
                },
        )
    }

    @Test
    fun `publication age preserves exact SLO buckets and invalid timestamp labels`() {
        val timestamp = OffsetDateTime.ofInstant(now, ZoneOffset.UTC)
        for (room in listOf("group:test", "user:test")) {
            metrics.publicationAttempted(outboxEvent(room).copy(createdAt = timestamp.minusNanos(125_000_000)), timestamp)
            metrics.publicationAttempted(outboxEvent(room), timestamp)
            metrics.publicationAttempted(outboxEvent(room).copy(createdAt = timestamp.plusNanos(1)), timestamp)
            val kind = room.substringBefore(':')
            assertScraped(
                "messenger_outbox_publication_age_seconds_count{room_kind=\"$kind\"} 1",
                "messenger_outbox_publication_age_seconds_sum{room_kind=\"$kind\"} 0.125",
                "messenger_outbox_publication_age_seconds_bucket{room_kind=\"$kind\",le=\"0.1\"} 0",
                "messenger_outbox_publication_age_seconds_bucket{room_kind=\"$kind\",le=\"0.25\"} 1",
                "messenger_outbox_publication_age_seconds_bucket{room_kind=\"$kind\",le=\"+Inf\"} 1",
                "messenger_outbox_publication_age_invalid_total{reason=\"missing\",room_kind=\"$kind\"} 1.0",
                "messenger_outbox_publication_age_invalid_total{reason=\"future\",room_kind=\"$kind\"} 1.0",
            )
            assertEquals(
                listOf(1.0, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1000.0, 2500.0, 5000.0, 10000.0),
                registry.get("messenger.outbox.publication.age").tag("room_kind", kind)
                    .timer().takeSnapshot().histogramCounts()
                    .map {
                        it.bucket(TimeUnit.MILLISECONDS)
                    },
            )
        }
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
