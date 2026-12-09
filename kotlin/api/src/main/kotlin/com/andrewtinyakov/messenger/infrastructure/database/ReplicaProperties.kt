package com.andrewtinyakov.messenger.infrastructure.database

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

@ConfigurationProperties("messenger.database.replica")
data class ReplicaProperties(
    val url: String? = null,
    val maxStaleness: Duration,
    val checkInterval: Duration,
) {
    init {
        require(maxStaleness.isPositive) {
            "Replica staleness limit must be positive"
        }
        require(checkInterval.isPositive) {
            "Replica check interval must be positive"
        }
    }
}
