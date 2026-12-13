package com.andrewtinyakov.messenger.shared.retry

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import java.time.Duration

class ExponentialBackoffTests {
    @Test
    fun `delays double from the initial delay and the maximum bounds the jittered delay`() {
        fun backoff(
            sample: Double,
        ) = ExponentialBackoff(initial = Duration.ofSeconds(1), max = Duration.ofSeconds(30), spread = 0.2) {
            sample
        }

        assertThat(
            (1..7).map {
                backoff(0.5).delayAfter(it).toSeconds()
            },
        ).containsExactly(1L, 2L, 4L, 8L, 16L, 30L, 30L)
        assertThat(backoff(0.5).delayAfter(0)).isEqualTo(Duration.ofSeconds(1))
        assertThat(backoff(0.0).delayAfter(1)).isEqualTo(Duration.ofMillis(800))
        assertThat(backoff(1.0).delayAfter(1)).isEqualTo(Duration.ofMillis(1200))
        assertThat(backoff(1.0).delayAfter(6)).isEqualTo(Duration.ofSeconds(30))
        assertThat(backoff(0.0).delayAfter(Int.MAX_VALUE)).isEqualTo(Duration.ofSeconds(24))
    }

    @Test
    fun `invalid settings are rejected`() {
        listOf(
            { ExponentialBackoff(Duration.ZERO, Duration.ofSeconds(1), 0.2) },
            { ExponentialBackoff(Duration.ofSeconds(2), Duration.ofSeconds(1), 0.2) },
            { ExponentialBackoff(Duration.ofSeconds(1), Duration.ofSeconds(2), 1.0) },
            { ExponentialBackoff(Duration.ofSeconds(1), Duration.ofSeconds(2), -0.1) },
        )
            .forEach {
                assertThatThrownBy(it::invoke).isInstanceOf(IllegalArgumentException::class.java)
            }
    }
}
