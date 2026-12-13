package com.andrewtinyakov.messenger.shared.crypto

class ProtectedBody internal constructor(
    val chatId: String,
    val messageId: String,
    val revision: Long,
    val stored: String,
) {
    fun isBoundTo(
        chatId: String,
        messageId: String,
        revision: Long,
    ): Boolean = this.chatId == chatId && this.messageId == messageId && this.revision == revision

    override fun equals(
        other: Any?,
    ): Boolean = other is ProtectedBody && other.isBoundTo(chatId, messageId, revision) && other.stored == stored

    override fun hashCode(): Int = stored.hashCode()

    override fun toString(): String = "ProtectedBody(chatId=$chatId, messageId=$messageId, revision=$revision)"

    companion object {
        fun fromStorage(
            chatId: String,
            messageId: String,
            revision: Long,
            stored: String,
        ): ProtectedBody = ProtectedBody(chatId, messageId, revision, stored)
    }
}
