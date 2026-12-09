package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot

interface MessageVisibilityRepository {
    fun snapshot(
        chatId: ChatId,
        userId: UserId,
    ): VisibilitySnapshot?
}
