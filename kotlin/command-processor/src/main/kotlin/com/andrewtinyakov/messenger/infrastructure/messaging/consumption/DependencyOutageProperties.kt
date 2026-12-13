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
}
