package com.andrewtinyakov.messenger.message.model.pin

import com.andrewtinyakov.messenger.message.model.MessageId

data class VisiblePins(
    val pinnedIds: List<MessageId>,
    val page: List<PinnedMessageView>,
)
