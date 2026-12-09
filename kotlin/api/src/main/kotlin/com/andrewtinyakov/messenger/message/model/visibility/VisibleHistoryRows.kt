package com.andrewtinyakov.messenger.message.model.visibility

import com.andrewtinyakov.messenger.message.model.Message

data class VisibleHistoryRows(
    val snapshot: VisibilitySnapshot,
    val start: Long,
    val spanEnd: Long?,
    val messages: List<Message>,
)
