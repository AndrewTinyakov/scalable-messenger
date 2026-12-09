package com.andrewtinyakov.messenger.infrastructure.outbox

import java.time.OffsetDateTime

data class ClaimedOutboxMessage(
    val message: OutboxMessage,
    val attempt: Int,
    val previousLeaseUntil: OffsetDateTime?,
    val anchor: Boolean = true,
)
