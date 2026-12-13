package com.andrewtinyakov.messenger.infrastructure.outbox

import java.time.OffsetDateTime

const val UNORDERED_GROUP_HINT = 0L

data class OutboxMessage(
    val id: EventId,
    val room: String,
    val payload: String,
    val groupPublicationOrder: Long? = null,
    val createdAt: OffsetDateTime? = null,
    val replayPayload: String? = null,
    val latestPayload: String? = null,
    val bucket: Int = OutboxBuckets.forRoom(room),
    val fence: BucketFence? = null,
)
