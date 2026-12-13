package com.andrewtinyakov.messenger.infrastructure.redis

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.model.UserSummary
import com.andrewtinyakov.messenger.auth.repository.UserRepository
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.generated.messaging.event.SavedMessageReferenceV1
import com.andrewtinyakov.messenger.infrastructure.outbox.EventId
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.redis.monitoring.PublicationHydrationMetrics
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.repository.MessageRepository
import com.andrewtinyakov.messenger.shared.id.newId
import com.fasterxml.jackson.annotation.JsonInclude
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`
import tools.jackson.databind.json.JsonMapper
import java.time.OffsetDateTime

class PublicationHydrationTests {
    private val mapper = JsonMapper.builder()
        .changeDefaultPropertyInclusion {
            it.withValueInclusion(JsonInclude.Include.NON_NULL)
        }.build()
    private val repository = mock(MessageRepository::class.java)
    private val users = mock(UserRepository::class.java)
    private val hydration = PublicationHydration(repository, users, mapper, PublicationHydrationMetrics(SimpleMeterRegistry()))
    private val chat = ChatId(newId())
    private val id = MessageId(newId())

    @Test
    fun `direct recipient publications hydrate one current message and retain no replay body or quote`() {
        val target = MessageId(newId())
        val message = Message(id, chat, 8, UserId(newId()), "current body", OffsetDateTime.now(), replyToMessageId = target)
        `when`(repository.findMessagesForPublication(listOf(id))).thenReturn(listOf(message))
        val rows = listOf(reference("user:${newId()}"), reference("user:${newId()}"))
        val result = hydration.prepare(rows)
        verify(repository).findMessagesForPublication(listOf(id))
        result.forEach { row ->
            val live = mapper.readValue(row.payload, Map::class.java)
            assertEquals("current body", live["body"])
            assertEquals(target.value, live["replyToMessageId"])
            assertFalse(live.containsKey("replyBody"))
            val replay = mapper.readValue(row.replayPayload, Map::class.java)
            assertEquals("history_changed", replay["type"])
            assertEquals("8", replay["sequence"])
            assertFalse(replay.containsKey("body"))
            assertFalse(replay.containsKey("replyBody"))
        }
    }

    @Test
    fun `a message deleted after claim produces only a bodyless recovery hint`() {
        `when`(repository.findMessagesForPublication(listOf(id))).thenReturn(emptyList())
        val row = hydration.prepare(listOf(reference("group:${chat.value}"))).single()
        assertEquals(row.payload, row.replayPayload)
        val live = mapper.readValue(row.payload, Map::class.java)
        assertEquals("history_changed", live["type"])
        assertFalse(live.containsKey("body"))
        assertFalse(live.containsKey("requestId"))
    }

    @Test
    fun `group publications carry a compact chat-list preview only on the latest channel`() {
        val sender = UserId(newId())
        val body = "😀".repeat(170)
        val createdAt = OffsetDateTime.parse("2026-11-19T10:15:30.123Z")
        `when`(repository.findMessagesForPublication(listOf(id))).thenReturn(listOf(Message(id, chat, 8, sender, body, createdAt)))
        `when`(users.findSummaries(setOf(sender))).thenReturn(listOf(UserSummary(sender, "ada_lovelace")))
        val (group, direct) = hydration.prepare(listOf(reference("group:${chat.value}"), reference("user:${newId()}")))
        assertFalse(group.replayPayload!!.contains("😀"))
        val latest = mapper.readValue(group.latestPayload, Map::class.java)
        assertEquals(setOf("data"), latest.keys)
        val compact = latest["data"] as Map<*, *>
        assertEquals(
            mapOf(
                "chatId" to chat.value,
                "sequence" to "8",
                "messageId" to id.value,
                "senderId" to sender.value,
                "senderUsername" to "ada_lovelace",
                "preview" to "😀".repeat(160),
            ),
            compact - "createdAt",
        )
        assertEquals(createdAt, OffsetDateTime.parse(compact["createdAt"] as String))
        assertNull(direct.latestPayload)
    }

    @Test
    fun `a delayed group save cannot disclose a later edit before membership revocation`() {
        val sender = UserId(newId())
        val edited = Message(id, chat, 8, sender, "after removal", OffsetDateTime.now(), messageVersion = 2)
        `when`(repository.findMessagesForPublication(listOf(id))).thenReturn(listOf(edited))
        `when`(users.findSummaries(setOf(sender))).thenReturn(listOf(UserSummary(sender, "ada_lovelace")))

        val row = hydration.prepare(listOf(reference("group:${chat.value}"))).single()

        assertEquals(row.payload, row.replayPayload)
        val hint = mapper.readValue(row.payload, Map::class.java)
        assertEquals("history_changed", hint["type"])
        assertEquals("8", hint["sequence"])
        assertFalse(hint.containsKey("body"))
        assertEquals(
            mapOf("data" to mapOf("chatId" to chat.value, "sequence" to "8")),
            mapper.readValue(row.latestPayload, Map::class.java),
        )
    }

    @Test
    fun `a deleted group message gets a bodyless latest value`() {
        `when`(repository.findMessagesForPublication(listOf(id))).thenReturn(emptyList())
        `when`(users.findSummaries(emptySet())).thenReturn(emptyList())
        val row = hydration.prepare(listOf(reference("group:${chat.value}"))).single()
        assertEquals(
            mapOf("data" to mapOf("chatId" to chat.value, "sequence" to "8")),
            mapper.readValue(row.latestPayload, Map::class.java),
        )
    }

    private fun reference(
        room: String,
    ): OutboxMessage {
        val eventId = EventId(newId())
        return OutboxMessage(
            eventId,
            room,
            mapper.writeValueAsString(SavedMessageReferenceV1.create(eventId.value, room, chat.value, newId(), id.value, "8")),
        )
    }
}
