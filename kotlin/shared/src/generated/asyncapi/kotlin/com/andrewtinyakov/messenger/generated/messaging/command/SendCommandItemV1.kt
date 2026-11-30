package com.andrewtinyakov.messenger.generated.messaging.command


data class SendCommandItemV1(
    val requestId: String,
    val body: String,
    val replyToMessageId: String? = null,
    val forwardFromChatId: String? = null,
    val forwardFromMessageId: String? = null,
)