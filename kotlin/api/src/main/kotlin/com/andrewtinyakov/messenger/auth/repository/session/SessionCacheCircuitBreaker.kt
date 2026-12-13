package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.config.SessionCacheCircuitBreakerProperties
import java.time.Clock
import java.time.Instant
import java.util.concurrent.atomic.AtomicReference

internal class SessionCacheCircuitBreaker(
    private val properties: SessionCacheCircuitBreakerProperties,
    private val clock: Clock,
) {
    private val state = AtomicReference<BreakerState>(BreakerState.Closed(0))

    fun tryAcquire(): Boolean {
        while (true) {
            when (val current = state.get()) {
                is BreakerState.Closed -> {
                    return true
                }

                BreakerState.Probing -> {
                    return false
                }

                is BreakerState.Open -> {
                    if (clock.instant() < current.until) {
                        return false
                    }
                    if (state.compareAndSet(current, BreakerState.Probing)) {
                        return true
                    }
                }
            }
        }
    }

    fun recordSuccess() {
        state.updateAndGet {
            if (it is BreakerState.Open) {
                it
            } else {
                BreakerState.Closed(0)
            }
        }
    }

    fun recordFailure(): BreakerTransition {
        while (true) {
            val current = state.get()
            val next = when (current) {
                is BreakerState.Closed -> {
                    val failures = current.consecutiveFailures + 1
                    if (failures < properties.failureThreshold) {
                        BreakerState.Closed(failures)
                    } else {
                        open()
                    }
                }

                BreakerState.Probing -> {
                    open()
                }

                is BreakerState.Open -> {
                    return BreakerTransition.NONE
                }
            }
            if (state.compareAndSet(current, next)) {
                return if (next is BreakerState.Open) {
                    BreakerTransition.OPENED
                } else {
                    BreakerTransition.NONE
                }
            }
        }
    }

    private fun open(): BreakerState.Open = BreakerState.Open(clock.instant().plus(properties.coolDown))
}
