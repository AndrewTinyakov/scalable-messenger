package com.andrewtinyakov.messenger.message.model

import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot

internal data class AroundRows(
    val snapshot: VisibilitySnapshot,
    val anchorMessageId: MessageId?,
    val messages: List<ProtectedMessage>,
    val hasOlder: Boolean,
    val hasNewer: Boolean,
    val coverageAfterSequence: Long,
    val coverageThroughSequence: Long,
)
