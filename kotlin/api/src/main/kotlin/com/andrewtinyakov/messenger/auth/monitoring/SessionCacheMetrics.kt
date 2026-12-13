package com.andrewtinyakov.messenger.auth.monitoring

import io.micrometer.core.instrument.Counter
import io.micrometer.core.instrument.MeterRegistry
import org.springframework.stereotype.Component

@Component
class SessionCacheMetrics(
    registry: MeterRegistry,
) {
    private val lookups = SessionLookupOutcome.entries.associateWith { outcome ->
        Counter.builder("messenger.auth.session.cache.lookups")
            .description("Session validations by whether Redis, PostgreSQL or an in-flight PostgreSQL read served them.")
            .tag("outcome", outcome.metricValue())
            .register(registry)
    }
    private val fills = SessionFillOutcome.entries.associateWith { outcome ->
        Counter.builder("messenger.auth.session.cache.fills")
            .description("Session cache fills by whether Redis stored the entry.")
            .tag("outcome", outcome.metricValue())
            .register(registry)
    }
    private val failures = SessionCacheOperation.entries.associateWith { operation ->
        Counter.builder("messenger.auth.session.cache.redis.failures")
            .description("Session cache Redis operations that failed or timed out.")
            .tag("operation", operation.metricValue())
            .register(registry)
    }
    private val skipped = SessionCacheOperation.entries.associateWith { operation ->
        Counter.builder("messenger.auth.session.cache.breaker.skipped")
            .description("Session cache Redis operations skipped while the circuit breaker was open.")
            .tag("operation", operation.metricValue())
            .register(registry)
    }
    private val joinTimeouts = Counter.builder("messenger.auth.session.cache.join.timeouts")
        .description("Session validations that stopped waiting for an in-flight PostgreSQL read and read PostgreSQL themselves.")
        .register(registry)
    private val opened = Counter.builder("messenger.auth.session.cache.breaker.opened")
        .description("Times the session cache circuit breaker opened.")
        .register(registry)

    fun lookedUp(
        outcome: SessionLookupOutcome,
        sessions: Int,
    ) = checkNotNull(lookups[outcome]).increment(sessions.toDouble())

    fun filled(
        outcome: SessionFillOutcome,
    ) = checkNotNull(fills[outcome]).increment()

    fun failed(
        operation: SessionCacheOperation,
    ) = checkNotNull(failures[operation]).increment()

    fun skipped(
        operation: SessionCacheOperation,
    ) = checkNotNull(skipped[operation]).increment()

    fun joinTimedOut(
        sessions: Int,
    ) = joinTimeouts.increment(sessions.toDouble())

    fun breakerOpened() = opened.increment()

    private companion object {
        fun Enum<*>.metricValue(): String = name.lowercase()
    }
}
