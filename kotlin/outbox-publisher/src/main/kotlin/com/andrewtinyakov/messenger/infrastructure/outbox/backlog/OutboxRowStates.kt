package com.andrewtinyakov.messenger.infrastructure.outbox.backlog

import java.time.OffsetDateTime

data class OutboxRowStates(
    val rows: Map<OutboxRowState, Long>,
    val oldestCreatedAt: Map<OutboxRowState, OffsetDateTime>,
    val window: Int,
) {
    val examined: Long
        get() = rows.values.sum()

    val truncated: Boolean
        get() = examined >= window
}
