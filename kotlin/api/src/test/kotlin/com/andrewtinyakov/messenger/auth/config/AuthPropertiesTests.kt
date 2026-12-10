package com.andrewtinyakov.messenger.auth.config

import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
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
    fun `a revocation fence outlives the fill window, clock skew and a backward clock step`() {
        SessionCacheProperties(
            ttl = Duration.ofSeconds(3),
            redisTimeout = Duration.ofMillis(250),
            revocationFenceTtl = Duration.ofMillis(3500),
        )
        assertThrows(IllegalArgumentException::class.java) {
            SessionCacheProperties(
                ttl = Duration.ofSeconds(3),
                redisTimeout = Duration.ofMillis(250),
                revocationFenceTtl = Duration.ofMillis(3499),
            )
        }
    }
}
