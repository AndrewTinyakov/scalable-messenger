package com.andrewtinyakov.messenger.infrastructure.outbox

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class BucketOwnershipTests {
    @Test
    fun `group events use the chat bucket even when constructed from the room alone`() {
        val chat = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
        val room = "group:$chat"
        assertEquals(OutboxBuckets.forRoom("user:test", chat), outboxEvent(room).bucket)
        assertEquals(outboxEvent(room).bucket, OutboxBuckets.forRoom(room, chat))
    }

    @Test
    fun `each bucket has one preferred owner and only the departed owners buckets move`() {
        val members = listOf("a", "b", "c")
        val before = members.associateWith {
            preferredBuckets(it, members)
        }
        val buckets = before.values.flatten()
        assertEquals(OutboxBuckets.COUNT, buckets.size)
        assertEquals(OutboxBuckets.COUNT, buckets.distinct().size)
        val remaining = members.drop(1)
        remaining.forEach {
            val after = preferredBuckets(it, remaining.reversed())
            assertTrue(after.containsAll(before.getValue(it)))
        }
        assertEquals(OutboxBuckets.COUNT, preferredBuckets("c", listOf("c")).size)
    }
}
