package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

@ConfigurationProperties("messenger.messaging.dependency-saturation")
data class DependencySaturationProperties(
    val pause: Duration = Duration.ofMillis(250),
) {
    init {
        require(pause in Duration.ofMillis(1)..Duration.ofSeconds(5)) {
            "Dependency saturation pause must be between 1 millisecond and 5 seconds"
        }
    }
}
