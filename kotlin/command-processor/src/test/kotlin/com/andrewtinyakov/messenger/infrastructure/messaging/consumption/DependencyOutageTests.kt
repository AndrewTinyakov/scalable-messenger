package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import org.assertj.core.api.Assertions.assertThat
import org.jooq.exception.DataAccessException
import org.junit.jupiter.api.Test
import org.postgresql.util.PSQLException
import org.postgresql.util.PSQLState
import org.springframework.boot.test.context.runner.ApplicationContextRunner
import org.springframework.dao.CannotAcquireLockException
import org.springframework.dao.DataAccessResourceFailureException
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.dao.QueryTimeoutException
import org.springframework.jdbc.CannotGetJdbcConnectionException
import org.springframework.transaction.CannotCreateTransactionException
import org.springframework.transaction.TransactionSystemException
import java.sql.SQLException
import java.sql.SQLTransientConnectionException
import java.time.Duration

class DependencyOutageTests {
    @Test
    fun `connection and server availability failures are outages`() {
        listOf(
            CannotCreateTransactionException("Could not open JDBC Connection", SQLTransientConnectionException("pool timeout")),
            CannotGetJdbcConnectionException("no connection"),
            DataAccessResourceFailureException("I/O error", PSQLException("connection lost", PSQLState.CONNECTION_FAILURE)),
            DataAccessException("terminated", SQLException("terminating connection due to administrator command", "57P01")),
            DataAccessException("too many", SQLException("too many connections", "53300")),
            CannotCreateTransactionException("no transaction"),
            TransactionSystemException("JDBC rollback failed", SQLException("Connection is closed"))
                .apply {
                    initApplicationException(
                        DataAccessResourceFailureException("I/O error", PSQLException("I/O error", PSQLState.CONNECTION_FAILURE)),
                    )
                },
        )
            .forEach {
                assertThat(it.isDependencyOutage()).describedAs(it.toString()).isTrue()
            }
    }

    @Test
    fun `failures a message can cause on a healthy database are not outages`() {
        listOf(
            DataAccessResourceFailureException("index row too large", SQLException("index row size exceeds maximum", "54000")),
            QueryTimeoutException("canceled", SQLException("canceling statement due to statement timeout", "57014")),
            CannotAcquireLockException("deadlock", SQLException("deadlock detected", "40P01")),
            DataIntegrityViolationException("duplicate", SQLException("duplicate key", "23505")),
            IllegalArgumentException("invalid"),
            TransactionSystemException("commit failed", SQLException("could not serialize access", "40001")),
            IllegalStateException("loop")
                .apply {
                    initCause(IllegalStateException("inner"))
                },
        )
            .forEach {
                assertThat(it.isDependencyOutage()).describedAs(it.toString()).isFalse()
            }
    }

    @Test
    fun `backoff doubles from its initial delay to its cap with bounded jitter`() {
        val properties = DependencyOutageProperties(initialDelay = Duration.ofSeconds(1), maxDelay = Duration.ofSeconds(30), jitter = 0.2)

        assertThat(
            (0..6).map {
                properties.delay(it, 0.5).toSeconds()
            },
        ).containsExactly(1L, 2L, 4L, 8L, 16L, 30L, 30L)
        assertThat(properties.delay(0, 0.0)).isEqualTo(Duration.ofMillis(800))
        assertThat(properties.delay(0, 1.0)).isEqualTo(Duration.ofMillis(1200))
        assertThat(properties.delay(5, 1.0)).isEqualTo(Duration.ofSeconds(30))
        assertThat(properties.delay(Int.MAX_VALUE, 0.0)).isEqualTo(Duration.ofSeconds(24))
    }

    @Test
    fun `outage settings bind with defaults and reject invalid values`() {
        val runner = ApplicationContextRunner().withUserConfiguration(DependencyOutagePropertiesConfiguration::class.java)
        runner.run { context ->
            assertThat(context.getBean(DependencyOutageProperties::class.java)).isEqualTo(DependencyOutageProperties())
        }
        runner.withPropertyValues("messenger.messaging.dependency-outage.initial-delay=250ms")
            .run { context ->
                assertThat(context.getBean(DependencyOutageProperties::class.java).initialDelay).isEqualTo(Duration.ofMillis(250))
            }
        listOf(
            "messenger.messaging.dependency-outage.initial-delay=0ms",
            "messenger.messaging.dependency-outage.max-delay=500ms",
            "messenger.messaging.dependency-outage.jitter=1",
            "messenger.messaging.dependency-outage.jitter=-0.1",
        )
            .forEach {
                runner.withPropertyValues(it)
                    .run { context ->
                        assertThat(context).hasFailed()
                    }
            }
    }
}
