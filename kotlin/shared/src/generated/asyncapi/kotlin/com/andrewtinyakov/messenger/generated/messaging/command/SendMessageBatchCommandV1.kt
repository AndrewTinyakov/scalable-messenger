package com.andrewtinyakov.messenger.generated.messaging.command


data class SendMessageBatchCommandV1(
    val version: Int,
    val chatId: String? = null,
    val recipientId: String? = null,
    val senderId: String,
    val sentAt: java.time.OffsetDateTime,
    val items: List<SendCommandItemV1>,
) {
    init {
        require(version == 1)
    }

    companion object {
        fun create(
            chatId: String? = null,
            recipientId: String? = null,
            senderId: String,
            sentAt: java.time.OffsetDateTime,
            items: List<SendCommandItemV1>,
        ): SendMessageBatchCommandV1 = SendMessageBatchCommandV1(
            version = 1,
            chatId = chatId,
            recipientId = recipientId,
            senderId = senderId,
            sentAt = sentAt,
            items = items,
        )
    }
}
