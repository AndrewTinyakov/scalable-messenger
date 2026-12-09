package com.andrewtinyakov.messenger

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxClaimRepository
import com.andrewtinyakov.messenger.infrastructure.outbox.backlog.OutboxBacklog
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import com.andrewtinyakov.messenger.infrastructure.outbox.publication.OutboxPublicationService
import com.andrewtinyakov.messenger.infrastructure.outbox.publication.publishAndWait
import com.andrewtinyakov.messenger.message.repository.MessageRepository
import io.micrometer.core.instrument.MeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.testcontainers.containers.GenericContainer
import org.testcontainers.containers.PostgreSQLContainer
import org.testcontainers.junit.jupiter.Container
import org.testcontainers.junit.jupiter.Testcontainers
import java.time.Duration

@Testcontainers
@SpringBootTest(classes = [MessengerOutboxPublisherApplication::class], webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class PublisherApplicationTests {
    @Autowired private lateinit var publication: OutboxPublicationService

    @Autowired private lateinit var messages: MessageRepository

    @Autowired private lateinit var outbox: OutboxClaimRepository

    @Autowired private lateinit var registry: MeterRegistry

    @Test
    fun `publisher starts with its real hydration persistence adapter`() {
        assertNotNull(messages)
        assertEquals(0, publication.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
    }

    @Test
    fun `the running worker's claim transaction phases carry its thread entry point`() {
        val deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos()

        fun claims() = registry.find("messenger.outbox.claims").tag("trigger", OutboxClaimTrigger.STARTED.metricValue)
            .counters()
            .sumOf {
                it.count()
            }
        while (claims() == 0.0 && System.nanoTime() < deadline) Thread.onSpinWait()
        assertTrue(claims() >= 1.0)
        for (phase in listOf("begin", "active", "commit")) {
            val timers = registry.find("messenger.database.transaction.phase")
                .tags("entrypoint_kind", "thread", "entrypoint", "outbox-publisher", "phase", phase, "outcome", "success").timers()
            assertTrue(
                timers.sumOf {
                    it.count()
                } >= 1,
                "missing $phase phase",
            )
        }
    }

    @Test
    fun `backlog sample reads the real outbox table`() {
        assertEquals(OutboxBacklog(pending = 0, oldestCreatedAt = null), outbox.backlog())
    }

    companion object {
        @Container @JvmField
        val postgres = PostgreSQLContainer("postgres:19-alpine")

        @Container @JvmField
        val redis = GenericContainer("redis:7.4-alpine").withExposedPorts(6379)

        @JvmStatic
        @DynamicPropertySource
        fun properties(
            registry: DynamicPropertyRegistry,
        ) {
            registry.add("spring.datasource.url", postgres::getJdbcUrl)
            registry.add("spring.datasource.username", postgres::getUsername)
            registry.add("spring.datasource.password", postgres::getPassword)
            registry.add("spring.data.redis.host", redis::getHost)
            registry.add("spring.data.redis.port") {
                redis.getMappedPort(6379)
            }
        }
    }
}
