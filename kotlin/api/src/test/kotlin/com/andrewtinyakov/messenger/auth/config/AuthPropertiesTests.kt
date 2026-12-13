package com.andrewtinyakov.messenger.auth.config

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.boot.context.properties.bind.PropertySourcesPlaceholdersResolver
import org.springframework.boot.context.properties.source.ConfigurationPropertySources
import org.springframework.boot.env.YamlPropertySourceLoader
import org.springframework.core.io.ClassPathResource
import java.time.Duration

class AuthPropertiesTests {
    @Test
    fun `session renewal must happen within the session lifetime`() {
        AuthProperties(sessionRenewalInterval = Duration.ofMinutes(2), sessionLifetime = Duration.ofMinutes(3))
        assertThrows(IllegalArgumentException::class.java) {
            AuthProperties(sessionRenewalInterval = Duration.ofMinutes(3), sessionLifetime = Duration.ofMinutes(3))
        }
        assertThrows(IllegalArgumentException::class.java) {
            AuthProperties(sessionRenewalInterval = Duration.ofSeconds(-1))
        }
    }

    @Test
    fun `a revocation fence outlives the cache TTL, clock skew and a backward clock step`() {
        cacheProperties(ttl = Duration.ofSeconds(30), revocationFenceTtl = Duration.ofMillis(30500))
        cacheProperties(ttl = Duration.ofSeconds(3), revocationFenceTtl = Duration.ofMillis(3500))
        assertThrows(IllegalArgumentException::class.java) {
            cacheProperties(ttl = Duration.ofSeconds(30), revocationFenceTtl = Duration.ofMillis(30499))
        }
        assertThrows(IllegalArgumentException::class.java) {
            cacheProperties(ttl = Duration.ofMillis(30001), revocationFenceTtl = Duration.ofSeconds(60))
        }
    }

    @Test
    fun `session cache jitter is a fraction below one and the breaker needs positive bounds`() {
        cacheProperties(ttlJitter = 0.0)
        cacheProperties(ttlJitter = 0.99)
        for (jitter in listOf(-0.01, 1.0, Double.NaN)) {
            assertThrows(IllegalArgumentException::class.java) {
                cacheProperties(ttlJitter = jitter)
            }
        }
        assertThrows(IllegalArgumentException::class.java) {
            SessionCacheCircuitBreakerProperties(failureThreshold = 0, coolDown = Duration.ofSeconds(5))
        }
        assertThrows(IllegalArgumentException::class.java) {
            SessionCacheCircuitBreakerProperties(failureThreshold = 5, coolDown = Duration.ZERO)
        }
        for (joinTimeout in listOf(Duration.ZERO, Duration.ofMillis(-1))) {
            assertThrows(IllegalArgumentException::class.java) {
                cacheProperties(joinTimeout = joinTimeout)
            }
            assertThrows(IllegalArgumentException::class.java) {
                cacheProperties(joinFallbackReserve = joinTimeout)
            }
        }
    }

    @Test
    fun `a validation joins only reads younger than every allowed revocation fence by the clock skew margin`() {
        for (ttl in listOf(Duration.ZERO, Duration.ofSeconds(3), Duration.ofSeconds(30))) {
            val properties = cacheProperties(ttl = ttl)
            assertEquals(ttl.plusMillis(500), properties.minimumRevocationFenceTtl)
            assertEquals(ttl, properties.readFlightJoinWindow)
        }
    }

    @Test
    fun `application defaults enable a 30 second jittered cache with a breaker and joins within the gateway budget`() {
        val source = YamlPropertySourceLoader().load("application", ClassPathResource("application.yaml"))
        val binder = Binder(ConfigurationPropertySources.from(source), PropertySourcesPlaceholdersResolver(source))
        val properties = binder.bindOrCreate("messenger.auth.session-cache", SessionCacheProperties::class.java)

        assertEquals(
            cacheProperties(),
            properties,
        )
        assertTrue(properties.joinTimeout.plus(properties.joinFallbackReserve) < GATEWAY_API_TIMEOUT)
    }

    private fun cacheProperties(
        ttl: Duration = Duration.ofSeconds(30),
        ttlJitter: Double = 0.2,
        revocationFenceTtl: Duration = Duration.ofSeconds(60),
        joinTimeout: Duration = Duration.ofMillis(1500),
        joinFallbackReserve: Duration = Duration.ofSeconds(1),
    ) = SessionCacheProperties(
        ttl = ttl,
        ttlJitter = ttlJitter,
        redisTimeout = Duration.ofMillis(250),
        revocationFenceTtl = revocationFenceTtl,
        joinTimeout = joinTimeout,
        joinFallbackReserve = joinFallbackReserve,
        circuitBreaker = SessionCacheCircuitBreakerProperties(failureThreshold = 5, coolDown = Duration.ofSeconds(5)),
    )

    private companion object {
        val GATEWAY_API_TIMEOUT: Duration = Duration.ofSeconds(3)
    }
}
