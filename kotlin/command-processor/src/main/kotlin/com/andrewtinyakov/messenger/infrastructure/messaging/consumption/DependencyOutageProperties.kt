package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

@ConfigurationProperties("messenger.messaging.dependency-outage")
data class DependencyOutageProperties(
    val initialDelay: Duration = Duration.ofSeconds(1),
    val maxDelay: Duration = Duration.ofSeconds(30),
    val jitter: Double = 0.2,
) {
    init {
        require(initialDelay.isPositive) {
            "Dependency outage initial delay must be positive"
        }
        require(maxDelay >= initialDelay) {
            "Dependency outage maximum delay must be at least its initial delay"
        }
        require(jitter in 0.0..<1.0) {
            "Dependency outage jitter must be at least 0 and below 1"
        }
    }

    fun delay(
        attempt: Int,
        sample: Double,
    ): Duration {
        val doublings = attempt.coerceIn(0, MAX_DOUBLINGS)
        val base = initialDelay.multipliedBy(1L shl doublings).coerceAtMost(maxDelay)
        val factor = 1.0 + jitter * (2.0 * sample.coerceIn(0.0, 1.0) - 1.0)
        return Duration.ofNanos((base.toNanos() * factor).toLong()).coerceAtMost(maxDelay)
    }

    companion object {
        private const val MAX_DOUBLINGS = 30
    }
}
