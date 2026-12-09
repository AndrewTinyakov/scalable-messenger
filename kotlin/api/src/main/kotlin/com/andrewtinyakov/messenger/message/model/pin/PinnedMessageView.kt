package com.andrewtinyakov.messenger.message.model.pin

import com.andrewtinyakov.messenger.message.model.Message

data class PinnedMessageView(
    val pin: PinnedMessage,
    val message: Message,
)
