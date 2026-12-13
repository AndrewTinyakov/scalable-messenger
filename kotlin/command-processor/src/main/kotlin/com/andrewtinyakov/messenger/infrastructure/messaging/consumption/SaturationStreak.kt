package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

internal data class SaturationStreak(
    val since: Long,
    val failures: Int = 0,
)
