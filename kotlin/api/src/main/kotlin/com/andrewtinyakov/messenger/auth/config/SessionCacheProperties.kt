package com.andrewtinyakov.messenger.auth.config

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

internal val MAX_SESSION_CACHE_TTL: Duration = Duration.ofSeconds(30)
internal val SESSION_CLOCK_SKEW_ALLOWANCE: Duration = Duration.ofMillis(250)
private val REVOCATION_FENCE_MARGIN: Duration = SESSION_CLOCK_SKEW_ALLOWANCE.multipliedBy(2)

@ConfigurationProperties("messenger.auth.session-cache")
data class SessionCacheProperties(
    val ttl: Duration,
    val ttlJitter: Double,
    val redisTimeout: Duration,
    val revocationFenceTtl: Duration,
    val joinTimeout: Duration,
    val joinFallbackReserve: Duration,
    val circuitBreaker: SessionCacheCircuitBreakerProperties,
) {
    val minimumRevocationFenceTtl: Duration
        get() = ttl.plus(REVOCATION_FENCE_MARGIN)

    val readFlightJoinWindow: Duration
        get() = minimumRevocationFenceTtl.minus(REVOCATION_FENCE_MARGIN)

    init {
        require(ttl in Duration.ZERO..MAX_SESSION_CACHE_TTL) {
            "Session cache TTL must be between zero and ${MAX_SESSION_CACHE_TTL.toSeconds()} seconds"
        }
        require(ttlJitter in 0.0..<1.0) {
            "Session cache TTL jitter must be a fraction from zero up to one"
        }
        require(revocationFenceTtl >= minimumRevocationFenceTtl) {
            "Session revocation fence TTL must cover the cache TTL and clock skew"
        }
        require(redisTimeout > Duration.ZERO) {
            "Session cache Redis timeout must be positive"
        }
        require(joinTimeout > Duration.ZERO) {
            "Session cache join timeout must be positive"
        }
        require(joinFallbackReserve > Duration.ZERO) {
            "Session cache join fallback reserve must be positive"
        }
    }
}
