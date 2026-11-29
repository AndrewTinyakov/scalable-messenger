package com.andrewtinyakov.messenger.generated.messaging.event


data class LatestChatActivityV1(
    val chatId: String,
    val sequence: String,
    val messageId: String? = null,
    val senderId: String? = null,
    val senderUsername: String? = null,
    val createdAt: java.time.OffsetDateTime? = null,
    val preview: String? = null,
)