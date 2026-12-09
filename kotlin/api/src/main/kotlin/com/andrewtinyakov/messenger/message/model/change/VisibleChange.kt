package com.andrewtinyakov.messenger.message.model.change

import com.andrewtinyakov.messenger.message.model.Message

data class VisibleChange(
    val change: MessageChange,
    val current: Message?,
)
