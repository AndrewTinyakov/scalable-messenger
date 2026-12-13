package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import java.time.Duration

internal data class NextClaim(
    val trigger: OutboxClaimTrigger,
    val idleWait: Duration,
) {
    companion object {
        val STARTED = NextClaim(OutboxClaimTrigger.STARTED, Duration.ZERO)
        val CONTINUED = NextClaim(OutboxClaimTrigger.CONTINUED, Duration.ZERO)
    }
}
