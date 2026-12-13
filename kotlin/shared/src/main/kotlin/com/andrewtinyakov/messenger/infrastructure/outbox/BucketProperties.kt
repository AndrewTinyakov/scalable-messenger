package com.andrewtinyakov.messenger.infrastructure.outbox

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

@ConfigurationProperties("messenger.buckets")
data class BucketProperties(
    val enabled: Boolean,
    val lease: Duration,
    val refresh: Duration,
) {
    init {
        require(refresh.isPositive)
        require(refresh.multipliedBy(2) < lease)
    }
}
