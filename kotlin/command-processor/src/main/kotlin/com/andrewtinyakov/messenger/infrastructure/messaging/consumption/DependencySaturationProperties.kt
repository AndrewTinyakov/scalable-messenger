package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

@ConfigurationProperties("messenger.messaging.dependency-saturation")
data class DependencySaturationProperties(
    val pause: Duration,
    val outageAfterFailures: Int,
    val outageAfter: Duration,
) {
    init {
        require(pause in Duration.ofMillis(1)..Duration.ofSeconds(5)) {
            "Dependency saturation pause must be between 1 millisecond and 5 seconds"
        }
        require(outageAfterFailures >= 1) {
            "Dependency saturation must escalate to an outage after at least one failure"
        }
        require(outageAfter.isPositive) {
            "Dependency saturation outage threshold must be positive"
        }
    }
}
