package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

enum class OutboxClaimRole(
    val value: String,
) {
    ANCHOR("anchor"),
    TAIL("tail"),
}
