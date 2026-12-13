package com.andrewtinyakov.messenger.message.model

data class SavedMessage(
    val message: ProtectedMessage,
    val result: SendResult,
) {
    init {
        require(message.messageVersion == 1L) {
            "A saved message starts at its first revision"
        }
        require(result.messageId == message.id) {
            "Saved result must reference its message"
        }
        require(result.sequence == message.sequence) {
            "Saved result must carry its message sequence"
        }
    }
}
