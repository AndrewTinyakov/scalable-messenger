package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.change.VisibleChanges

interface VisibleChangeRepository {
    fun page(
        chatId: ChatId,
        userId: UserId,
        afterSeq: Long,
        limit: Int,
    ): VisibleChanges?
}
