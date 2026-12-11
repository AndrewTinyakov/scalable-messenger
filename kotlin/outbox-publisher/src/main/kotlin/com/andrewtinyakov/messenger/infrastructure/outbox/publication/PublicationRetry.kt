package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import java.time.Duration
import java.util.concurrent.ThreadLocalRandom

private const val MAX_DOUBLINGS = 20

internal class PublicationRetry(
    private val properties: OutboxPublisherProperties,
    private val random: () -> Double = {
        ThreadLocalRandom.current().nextDouble()
    },
) {
    fun delay(
        attempt: Int,
    ): Duration {
        val doublings = (attempt - 1).coerceIn(0, MAX_DOUBLINGS)
        val base = minOf(properties.retryDelay.multipliedBy(1L shl doublings), properties.maxRetryDelay)
        val spread = 1 + properties.retryJitter * (2 * random() - 1)
        return Duration.ofNanos((base.toNanos() * spread).toLong())
    }
}
