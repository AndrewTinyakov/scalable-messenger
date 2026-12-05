package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import java.time.Duration
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

internal class OutboxWakeup {
    private val pending = ArrayBlockingQueue<Unit>(1)

    fun signal() {
        pending.offer(Unit)
    }

    fun clear() {
        pending.clear()
    }

    fun await(
        timeout: Duration,
    ): Boolean = pending.poll(timeout.toNanos(), TimeUnit.NANOSECONDS) != null
}
