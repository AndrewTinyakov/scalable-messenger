package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import java.sql.Connection

internal sealed interface OutboxListenerState {
    data object Disconnected : OutboxListenerState

    data class Connected(
        val connection: Connection,
    ) : OutboxListenerState

    data object Stopping : OutboxListenerState
}
