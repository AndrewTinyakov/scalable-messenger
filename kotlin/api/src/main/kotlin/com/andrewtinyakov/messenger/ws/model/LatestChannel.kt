package com.andrewtinyakov.messenger.ws.model

import com.andrewtinyakov.messenger.chat.model.ChatId

object LatestChannel {
    const val MAX_PER_REQUEST = 100

    private val channel = Regex("[a-z]{1,32}:[0-7][0-9A-HJKMNP-TV-Z]{25}:latest")
    private val groupChannel = Regex("group:([0-7][0-9A-HJKMNP-TV-Z]{25}):latest")

    fun isValid(
        value: String,
    ): Boolean = channel.matches(value)

    fun group(
        value: String,
    ): ChatId? = groupChannel.matchEntire(value)?.groupValues?.get(1)?.let(::ChatId)
}
