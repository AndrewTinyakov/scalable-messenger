package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import org.assertj.core.api.Assertions.assertThat
import org.jooq.exception.DataAccessException
import org.junit.jupiter.api.Test
import org.postgresql.util.PSQLException
import org.postgresql.util.PSQLState
import org.springframework.boot.test.context.ConfigDataApplicationContextInitializer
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

class DependencyConditionsTests {
    @Test
    fun `connection and server availability failures are outages`() {
        listOf(
            CannotCreateTransactionException(
                "Could not open JDBC Connection",
                SQLTransientConnectionException(
                    "pool - Connection is not available, request timed out after 300ms",
                    "08001",
                    0,
                    PSQLException("Connection refused", PSQLState.CONNECTION_UNABLE_TO_CONNECT),
                ),
            ),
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
                assertThat(it.dependencyCondition()).describedAs(it.toString()).isEqualTo(DependencyCondition.UNAVAILABLE)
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
                assertThat(it.dependencyCondition()).describedAs(it.toString()).isNull()
            }
    }

    @Test
    fun `pool acquisition and bouncer wait timeouts on a healthy database are saturation`() {
        listOf(
            CannotCreateTransactionException(
                "Could not open JDBC Connection",
                SQLTransientConnectionException("pool - Connection is not available, request timed out after 300ms"),
            ),
            CannotGetJdbcConnectionException(
                "Failed to obtain JDBC Connection",
                SQLTransientConnectionException("pool - Connection is not available, request timed out after 300ms"),
            ),
            DataAccessException("wait", PSQLException("ERROR: query_wait_timeout", PSQLState.PROTOCOL_VIOLATION)),
        )
            .forEach {
                assertThat(it.dependencyCondition()).describedAs(it.toString()).isEqualTo(DependencyCondition.SATURATED)
            }
    }

    @Test
    fun `an unavailable server outranks saturation in the same failure`() {
        val failure = DataAccessException("wait", PSQLException("ERROR: query_wait_timeout", PSQLState.PROTOCOL_VIOLATION))
            .apply {
                addSuppressed(PSQLException("connection lost", PSQLState.CONNECTION_FAILURE))
            }

        assertThat(failure.dependencyCondition()).isEqualTo(DependencyCondition.UNAVAILABLE)
    }

    @Test
    fun `a pool timeout carrying a bouncer wait timeout is saturation despite its copied connection state`() {
        val failure = CannotCreateTransactionException(
            "Could not open JDBC Connection",
            SQLTransientConnectionException(
                "pool - Connection is not available, request timed out after 300ms",
                PSQLState.PROTOCOL_VIOLATION.state,
                0,
                PSQLException("ERROR: query_wait_timeout", PSQLState.PROTOCOL_VIOLATION),
            ),
        )

        assertThat(failure.dependencyCondition()).isEqualTo(DependencyCondition.SATURATED)
    }

    @Test
    fun `a closed pool is neither an outage nor saturation`() {
        assertThat(
            CannotCreateTransactionException("Could not open JDBC Connection", SQLException("HikariDataSource (pool) has been closed."))
                .dependencyCondition(),
        ).isNull()
    }

    @Test
    fun `pause settings bind from application yaml and reject invalid values`() {
        val runner = ApplicationContextRunner()
            .withInitializer(ConfigDataApplicationContextInitializer())
            .withUserConfiguration(DependencyPausePropertiesConfiguration::class.java)
        runner.run { context ->
            assertThat(context.getBean(DependencyOutageProperties::class.java)).isEqualTo(DependencyOutageProperties())
            assertThat(context.getBean(DependencySaturationProperties::class.java)).isEqualTo(
                DependencySaturationProperties(
                    pause = Duration.ofMillis(250),
                    outageAfterFailures = 10,
                    outageAfter = Duration.ofSeconds(60),
                ),
            )
        }
        runner.withPropertyValues(
            "messenger.messaging.dependency-outage.initial-delay=250ms",
            "messenger.messaging.dependency-saturation.pause=400ms",
            "messenger.messaging.dependency-saturation.outage-after-failures=3",
            "messenger.messaging.dependency-saturation.outage-after=5s",
        )
            .run { context ->
                assertThat(context.getBean(DependencyOutageProperties::class.java).initialDelay).isEqualTo(Duration.ofMillis(250))
                assertThat(context.getBean(DependencySaturationProperties::class.java)).isEqualTo(
                    DependencySaturationProperties(
                        pause = Duration.ofMillis(400),
                        outageAfterFailures = 3,
                        outageAfter = Duration.ofSeconds(5),
                    ),
                )
            }
        listOf(
            "messenger.messaging.dependency-outage.initial-delay=0ms",
            "messenger.messaging.dependency-outage.max-delay=500ms",
            "messenger.messaging.dependency-outage.jitter=1",
            "messenger.messaging.dependency-outage.jitter=-0.1",
            "messenger.messaging.dependency-saturation.pause=0ms",
            "messenger.messaging.dependency-saturation.pause=6s",
            "messenger.messaging.dependency-saturation.outage-after-failures=0",
            "messenger.messaging.dependency-saturation.outage-after=0s",
        )
            .forEach {
                runner.withPropertyValues(it)
                    .run { context ->
                        assertThat(context).hasFailed()
                    }
            }
    }
}
