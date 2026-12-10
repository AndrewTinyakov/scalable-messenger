package com.andrewtinyakov.messenger.auth.config

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

internal val MAX_SESSION_CACHE_TTL: Duration = Duration.ofSeconds(3)
internal val SESSION_CLOCK_SKEW_ALLOWANCE: Duration = Duration.ofMillis(250)

@ConfigurationProperties("messenger.auth.session-cache")
data class SessionCacheProperties(
    val ttl: Duration,
    val redisTimeout: Duration,
    val revocationFenceTtl: Duration,
) {
    init {
        require(ttl in Duration.ZERO..MAX_SESSION_CACHE_TTL) {
            "Session cache TTL must be between zero and ${MAX_SESSION_CACHE_TTL.toSeconds()} seconds"
        }
        require(revocationFenceTtl >= MAX_SESSION_CACHE_TTL.plus(SESSION_CLOCK_SKEW_ALLOWANCE.multipliedBy(2))) {
            "Session revocation fence TTL must cover the maximum fill window and clock skew"
        }
        require(redisTimeout > Duration.ZERO) {
            "Session cache Redis timeout must be positive"
        }
    }
}
