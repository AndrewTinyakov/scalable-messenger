package com.andrewtinyakov.messenger.infrastructure.messaging.rabbit

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.directPairKey

object CommandTopology {
    const val EXCHANGE = "messenger.commands"
    const val DEAD_EXCHANGE = "messenger.commands.dead"
    const val DEAD_QUEUE = "messenger.send.dead"
    const val DEFAULT_PARTITIONS = 4

    fun queues(
        partitions: Int,
    ): List<String> = (0 until partitions).map {
        "messenger.send.$it"
    }

    fun route(
        key: String,
        partitions: Int = DEFAULT_PARTITIONS,
    ): String {
        var hash = 0x811c9dc5u
        for (byte in key.toByteArray(Charsets.UTF_8)) {
            hash = (hash xor byte.toUByte().toUInt()) * 0x01000193u
        }
        return "messenger.send.${hash % partitions.toUInt()}"
    }

    fun routeDirect(
        senderId: UserId,
        recipientId: UserId,
    ): String = route(directPairKey(senderId, recipientId))
}
