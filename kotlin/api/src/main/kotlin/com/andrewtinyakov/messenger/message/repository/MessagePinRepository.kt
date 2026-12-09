package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.pin.PinScope
import com.andrewtinyakov.messenger.message.model.pin.VisiblePins

interface MessagePinRepository {
    fun lock(
        chatId: ChatId,
    )

    fun count(
        chatId: ChatId,
        viewerId: UserId?,
    ): Int

    fun pin(
        chatId: ChatId,
        sequence: Long,
        viewerId: UserId?,
    ): Boolean

    fun unpin(
        chatId: ChatId,
        sequence: Long,
        viewerId: UserId,
    ): Set<PinScope>

    fun unpinAll(
        chatId: ChatId,
        viewerId: UserId,
    ): Set<PinScope>

    fun visiblePins(
        chatId: ChatId,
        viewerId: UserId,
        beforeSequence: Long?,
        limit: Int,
    ): VisiblePins?

    fun exists(
        chatId: ChatId,
        sequence: Long,
        viewerId: UserId?,
    ): Boolean

    fun recordSharedChange(
        chatId: ChatId,
        seq: Long,
    )
}
