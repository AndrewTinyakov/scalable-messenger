package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.redis.RoomAddress

object OutboxBuckets {
    const val COUNT = 1024

    fun forRoom(
        room: String,
        chatId: String? = null,
    ): Int {
        val key = RoomAddress.groupChatId(room) ?: chatId ?: room
        return Math.floorMod(key.hashCode(), COUNT)
    }

    fun channel(
        bucket: Int,
    ): String = "messenger:outbox:$bucket"
}
