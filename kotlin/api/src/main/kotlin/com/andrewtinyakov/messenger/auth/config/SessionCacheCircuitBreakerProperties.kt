package com.andrewtinyakov.messenger.auth.config

import java.time.Duration

data class SessionCacheCircuitBreakerProperties(
    val failureThreshold: Int,
    val coolDown: Duration,
) {
    init {
        require(failureThreshold > 0) {
            "Session cache circuit breaker failure threshold must be positive"
        }
        require(coolDown > Duration.ZERO) {
            "Session cache circuit breaker cool-down must be positive"
        }
    }
}
