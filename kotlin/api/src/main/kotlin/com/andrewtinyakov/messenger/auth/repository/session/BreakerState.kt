package com.andrewtinyakov.messenger.auth.repository.session

import java.time.Instant

internal sealed interface BreakerState {
    data class Closed(
        val consecutiveFailures: Int,
    ) : BreakerState

    data class Open(
        val until: Instant,
    ) : BreakerState

    data object Probing : BreakerState
}
