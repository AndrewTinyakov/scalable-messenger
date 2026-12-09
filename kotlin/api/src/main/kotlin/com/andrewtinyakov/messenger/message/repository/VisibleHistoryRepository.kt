package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.visibility.VisibleHistoryRows

interface VisibleHistoryRepository {
    fun page(
        chatId: ChatId,
        userId: UserId,
        cursor: Long?,
        ascending: Boolean,
        limit: Int,
    ): VisibleHistoryRows?
}
