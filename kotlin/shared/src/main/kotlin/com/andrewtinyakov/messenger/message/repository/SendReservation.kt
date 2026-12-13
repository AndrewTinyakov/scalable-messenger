package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.RequestId

data class SendReservation(
    val senderId: UserId,
    val requestId: RequestId,
    val chatId: ChatId?,
    val recipientId: UserId?,
    val fingerprint: String,
)
