package com.andrewtinyakov.messenger.auth.model

import java.time.Duration

class ValidationDeadline private constructor(
    private val startedAt: Long,
    private val budget: Duration,
) {
    fun remaining(): Duration = budget.minusNanos(System.nanoTime() - startedAt).coerceAtLeast(Duration.ZERO)

    companion object {
        fun after(
            budget: Duration,
        ): ValidationDeadline = ValidationDeadline(System.nanoTime(), budget)
    }
}
