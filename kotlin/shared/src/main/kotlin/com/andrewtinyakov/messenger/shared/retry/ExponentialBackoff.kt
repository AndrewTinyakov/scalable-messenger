package com.andrewtinyakov.messenger.shared.retry

import java.time.Duration
import java.util.concurrent.ThreadLocalRandom

class ExponentialBackoff(
    val initial: Duration,
    val max: Duration,
    val spread: Double,
    private val random: () -> Double = {
        ThreadLocalRandom.current().nextDouble()
    },
) {
    init {
        require(initial.isPositive) {
            "Backoff initial delay must be positive"
        }
        require(max >= initial) {
            "Backoff maximum delay must be at least its initial delay"
        }
        require(spread in 0.0..<1.0) {
            "Backoff spread must be at least 0 and below 1"
        }
    }

    fun delayAfter(
        failures: Int,
    ): Duration {
        val doublings = (failures - 1).coerceIn(0, MAX_DOUBLINGS)
        val base = initial.multipliedBy(1L shl doublings).coerceAtMost(max)
        val factor = 1.0 + spread * (2.0 * random().coerceIn(0.0, 1.0) - 1.0)
        return Duration.ofNanos((base.toNanos() * factor).toLong()).coerceAtMost(max)
    }

    private companion object {
        const val MAX_DOUBLINGS = 30
    }
}
