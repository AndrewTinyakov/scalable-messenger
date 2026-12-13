package com.andrewtinyakov.messenger.infrastructure.redis

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.repository.UserRepository
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.repository.ChatRepository
import com.andrewtinyakov.messenger.generated.messaging.event.ChatDeletedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.HistoryChangedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.MemberRemovedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.PinsChangedEventV1
import com.andrewtinyakov.messenger.infrastructure.outbox.BucketFence
import com.andrewtinyakov.messenger.infrastructure.outbox.EventId
import com.andrewtinyakov.messenger.infrastructure.outbox.MemoryOutbox
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxMetrics
import com.andrewtinyakov.messenger.infrastructure.outbox.outboxEvent
import com.andrewtinyakov.messenger.infrastructure.outbox.outboxTransactions
import com.andrewtinyakov.messenger.infrastructure.outbox.publication.OutboxPublicationService
import com.andrewtinyakov.messenger.infrastructure.outbox.publication.publishAndWait
import com.andrewtinyakov.messenger.infrastructure.redis.monitoring.PublicationHydrationMetrics
import com.andrewtinyakov.messenger.message.repository.MessageRepository
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.id.newId
import com.fasterxml.jackson.annotation.JsonInclude
import io.lettuce.core.RedisClient
import io.lettuce.core.pubsub.RedisPubSubAdapter
import io.lettuce.core.resource.ClientResources
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.mockito.Mockito.mock
import org.mockito.Mockito.`when`
import org.springframework.data.domain.Range
import org.springframework.data.redis.connection.ReactiveRedisConnection
import org.springframework.data.redis.connection.ReactiveRedisConnectionFactory
import org.springframework.data.redis.connection.RedisStandaloneConfiguration
import org.springframework.data.redis.connection.lettuce.LettuceClientConfiguration
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory
import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.data.redis.core.StringRedisTemplate
import tools.jackson.databind.json.JsonMapper
import tools.jackson.databind.node.ObjectNode
import java.net.URI
import java.nio.file.Path
import java.time.Clock
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.io.path.readText

class RoomEventPublisherIntegrationTests {
    private val publishers = mutableListOf<RoomEventPublisher>()

    @Test
    fun `retries and read hints preserve the ordered watermark and stale owners cannot append`() {
        withRedis { factory ->
            val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))
            val room = "group:${newId()}"
            val fence = BucketFence(3, System.currentTimeMillis() + 60000)
            val first = outboxEvent(room).copy(fence = fence, groupPublicationOrder = 10L)
            val hint = outboxEvent(room).copy(fence = fence, groupPublicationOrder = null)
            publisher.publish(first)
            publisher.publish(hint)
            publisher.publish(hint)
            publisher.publish(outboxEvent(room).copy(fence = fence, groupPublicationOrder = 9L))
            assertThrows(RuntimeException::class.java) {
                publisher.publish(outboxEvent(room).copy(fence = fence.copy(generation = 2), groupPublicationOrder = 11L))
            }
            assertThrows(RuntimeException::class.java) {
                publisher.publish(outboxEvent(room).copy(fence = fence.copy(expiresAtMs = 1), groupPublicationOrder = 11L))
            }
            publisher.publish(outboxEvent(room).copy(fence = fence, groupPublicationOrder = 11L))
            assertEquals(3L, StringRedisTemplate(factory).opsForStream<String, String>().size("messenger:{$room}:stream"))
        }
    }

    @Test
    fun `a member removal asks the removed user's presence bucket to recheck once`() {
        withRedis { factory ->
            val mapper = JsonMapper.builder().build()
            val chatId = newId()
            val memberId = newId()
            val removal = { room: String ->
                val eventId = newId()
                OutboxMessage(
                    EventId(eventId),
                    room,
                    mapper.writeValueAsString(
                        MemberRemovedEventV1.create(eventId = eventId, room = room, chatId = chatId, memberId = memberId, seq = "2"),
                    ),
                )
            }
            withLiveMessages(factory, "presence:${PresenceBuckets.of(memberId)}") { received ->
                val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))
                publisher.publish(removal("user:$memberId"))
                publisher.publish(removal("group:$chatId"))
                assertEquals(mapOf("r" to listOf(memberId)), mapper.readValue(received.poll(1, TimeUnit.SECONDS), Map::class.java))
                assertEquals(null, received.poll(200, TimeUnit.MILLISECONDS))
            }
        }
    }

    @Test
    fun `a group deletion asks every member's presence bucket to recheck`() {
        withRedis { factory ->
            val mapper = JsonMapper.builder().build()
            val chatId = newId()
            val members = List(3) {
                newId()
            }
            val chats = mock(ChatRepository::class.java)
            `when`(chats.findMemberIds(ChatId(chatId))).thenReturn(members.map(::UserId))
            val room = "group:$chatId"
            val eventId = newId()
            val deletion = OutboxMessage(
                EventId(eventId),
                room,
                mapper.writeValueAsString(ChatDeletedEventV1.create(eventId = eventId, room = room, chatId = chatId, seq = "3")),
            )
            val revoked = mutableListOf<Any?>()
            withLiveMessages(
                factory,
                *members.map {
                    "presence:${PresenceBuckets.of(it)}"
                }.distinct().toTypedArray(),
            ) { received ->
                roomPublisher(ReactiveStringRedisTemplate(factory), chatRepository = chats).publish(deletion)
                while (true) {
                    val message = received.poll(500, TimeUnit.MILLISECONDS) ?: break
                    revoked.addAll(mapper.readValue(message, Map::class.java)["r"] as List<*>)
                }
            }
            assertEquals(
                members.sorted(),
                revoked.map {
                    it as String
                }.sorted(),
            )
        }
    }

    @Test
    fun `group publications mirror onto the latest channel in room order with controls and stale markers on one cursor`() {
        withRedis { factory ->
            val mapper = JsonMapper.builder().build()
            val chatId = newId()
            val removed = newId()
            val room = "group:$chatId"
            val activity = mapper.readTree(Path.of("../../contracts/fixtures/valid/latest-envelope.json").readText()).path("data")
            val latestValue = mapper.writeValueAsString(mapOf("data" to activity))

            fun saved(
                order: Long,
                sequence: String,
                latest: String? = null,
            ): OutboxMessage {
                val eventId = newId()
                val event = mapper.readTree(Path.of("../../contracts/fixtures/valid/message-saved.json").readText()) as ObjectNode
                event.put("room", room).put("eventId", eventId).put("chatId", chatId).put("sequence", sequence)
                val hint = mapper.writeValueAsString(
                    mapOf(
                        "type" to "history_changed",
                        "version" to 1,
                        "eventId" to eventId,
                        "room" to room,
                        "chatId" to chatId,
                        "sequence" to sequence,
                    ),
                )
                return OutboxMessage(
                    EventId(eventId),
                    room,
                    mapper.writeValueAsString(event),
                    groupPublicationOrder = order,
                    replayPayload = hint,
                    latestPayload = latest,
                )
            }
            val removalId = newId()
            val removal = OutboxMessage(
                EventId(removalId),
                room,
                mapper.writeValueAsString(
                    MemberRemovedEventV1.create(eventId = removalId, room = room, chatId = chatId, memberId = removed, seq = "3"),
                ),
                groupPublicationOrder = 2,
            )
            val deletionId = newId()
            val deletion = OutboxMessage(
                EventId(deletionId),
                room,
                mapper.writeValueAsString(ChatDeletedEventV1.create(eventId = deletionId, room = room, chatId = chatId, seq = "7")),
                groupPublicationOrder = 6,
            )
            val later = saved(3, "4")
            val editId = newId()
            val edit = OutboxMessage(
                EventId(editId),
                room,
                mapper.writeValueAsString(
                    HistoryChangedEventV1.create(eventId = editId, room = room, chatId = chatId, sequence = "5", seq = "5"),
                ),
                groupPublicationOrder = 4,
            )
            val pinId = newId()
            val pin = OutboxMessage(
                EventId(pinId),
                room,
                mapper.writeValueAsString(PinsChangedEventV1.create(eventId = pinId, room = room, chatId = chatId, seq = "6")),
                groupPublicationOrder = 5,
            )
            withShardMessages(factory, "messenger:{$room}:live", "messenger:{$room}:latest") { received ->
                val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))
                publisher.publish(saved(1, "2", latestValue))
                publisher.publish(removal)
                publisher.publish(later)
                publisher.publish(later)
                publisher.publish(edit)
                publisher.publish(pin)
                publisher.publish(deletion)
                val messages = generateSequence {
                    received.poll(500, TimeUnit.MILLISECONDS)
                }.toList()
                assertEquals(
                    List(6) {
                        listOf("messenger:{$room}:live", "messenger:{$room}:latest")
                    }.flatten(),
                    messages.map {
                        it.first
                    },
                )
                val pairs = messages.chunked(2)
                    .map { (live, latest) ->
                        mapper.readValue(live.second, Map::class.java) to mapper.readValue(latest.second, Map::class.java)
                    }
                pairs.forEachIndexed { index, (live, latest) ->
                    for (field in listOf(
                        "epoch",
                        "streamId",
                        "previousStreamId",
                    )) {
                        assertEquals(live[field], latest[field], "$field of $index")
                    }
                    assertEquals((index + 1).toString(), latest["groupPublicationOrder"])
                    assertTrue(
                        latest.keys.all {
                            it in
                                setOf(
                                    "epoch",
                                    "streamId",
                                    "previousStreamId",
                                    "groupPublicationOrder",
                                    "data",
                                    "control",
                                    "userIds",
                                    "stale",
                                )
                        },
                    )
                }
                assertEquals("", pairs[0].second["previousStreamId"])
                assertEquals(pairs[0].second["streamId"], pairs[1].second["previousStreamId"])
                assertEquals(mapper.convertValue(activity, Map::class.java), pairs[0].second["data"])
                assertEquals("REVOKE", pairs[1].second["control"])
                assertEquals(listOf(removed), pairs[1].second["userIds"])
                assertEquals(mapOf("chatId" to chatId, "sequence" to "4"), pairs[2].second["data"])
                assertEquals(true, pairs[3].second["stale"])
                assertTrue(
                    pairs[3].second.keys.none {
                        it in setOf("data", "control", "userIds")
                    },
                )
                assertTrue(
                    pairs[4].second.keys.none {
                        it in setOf("data", "control", "userIds", "stale")
                    },
                )
                assertEquals("CLOSE", pairs[5].second["control"])
                assertTrue(
                    pairs[5].second.keys.none {
                        it in setOf("data", "userIds", "stale")
                    },
                )
                val retained = StringRedisTemplate(
                    factory,
                ).opsForStream<String, String>().range("messenger:{$room}:stream", Range.unbounded())
                assertTrue(
                    retained!!.none { record ->
                        record.value.values.any {
                            it.contains("preview")
                        }
                    },
                )
                assertEquals(false, StringRedisTemplate(factory).hasKey("messenger:{$room}:latest"))
            }
        }
    }

    @Test
    fun `direct rooms publish no latest companion and null latest fields are rejected`() {
        withRedis { factory ->
            val user = "user:${newId()}"
            withShardMessages(factory, "messenger:{$user}:latest") { received ->
                roomPublisher(ReactiveStringRedisTemplate(factory)).publish(outboxEvent(user))
                assertEquals(null, received.poll(300, TimeUnit.MILLISECONDS))
            }
            val group = outboxEvent("group:${newId()}").copy(latestPayload = """{"data":null}""")
            val failure = assertThrows(RuntimeException::class.java) {
                roomPublisher(ReactiveStringRedisTemplate(factory)).publish(group)
            }
            assertTrue(
                generateSequence<Throwable>(failure) {
                    it.cause
                }
                    .any {
                        it.message?.contains("latest publication contains null") ==
                            true
                    },
            )
            assertEquals(false, StringRedisTemplate(factory).hasKey("messenger:{${group.room}}:stream"))
        }
    }

    @Test
    fun `body-bearing replay is rejected before retained history changes`() {
        withRedis { factory ->
            val row = outboxEvent()
                .let {
                    it.copy(payload = it.payload.dropLast(1) + ",\"body\":\"content\"}")
                }
            val failure = assertThrows(RuntimeException::class.java) {
                roomPublisher(ReactiveStringRedisTemplate(factory)).publish(row)
            }
            assertTrue(
                generateSequence<Throwable>(failure) {
                    it.cause
                }
                    .any {
                        it.message?.contains("replay content is forbidden") == true
                    },
            )
            assertEquals(false, StringRedisTemplate(factory).hasKey("messenger:{${row.room}}:stream"))
        }
    }

    @Test
    fun `live content is published while replay retains only recovery metadata`() {
        withRedis { factory ->
            val room = "group:${newId()}"
            val mapper = JsonMapper.builder().build()
            val id = newId()
            val hint = """{"type":"history_changed","version":1,"eventId":"$id","room":"$room","chatId":"${room.removePrefix(
                "group:",
            )}","sequence":"9"}"""
            val live = """{"type":"message_saved","eventId":"$id","room":"$room","body":"ephemeral message content"}"""
            val row = OutboxMessage(EventId(id), room, live, replayPayload = hint)
            val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))
            withLiveMessages(factory, room) { received ->
                publisher.publish(row)
                val envelope = mapper.readValue(received.poll(2, TimeUnit.SECONDS), Map::class.java)
                assertEquals("ephemeral message content", (envelope["event"] as Map<*, *>)["body"])
            }
            val retained = StringRedisTemplate(factory).opsForStream<String, String>()
                .range("messenger:{$room}:stream", Range.unbounded())!!
            assertEquals(
                listOf(hint),
                retained.map {
                    it.value["event"]
                },
            )
            assertEquals(
                hint.toByteArray().size.toString(),
                StringRedisTemplate(factory).opsForValue().get("messenger:{$room}:history-bytes"),
            )
        }
    }

    @Test
    fun `busy rooms retain a useful reconnect window beyond one thousand events`() {
        withRedis { factory ->
            val room = "group:test-${newId()}"
            val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))
            repeat(1100) {
                publisher.publish(outboxEvent(room))
            }
            val history = StringRedisTemplate(factory).opsForStream<String, String>()
            assertEquals(1100L, history.size("messenger:{$room}:stream"))
        }
    }

    @Test
    fun `history obeys payload bytes count and time bounds while publishing the latest event`() {
        withRedis { factory ->
            val redis = StringRedisTemplate(factory)
            val room = "group:test-${newId()}"
            val publisher = roomPublisher(
                ReactiveStringRedisTemplate(factory),
                properties = RedisRoomProperties(historyMaxLength = 3, historyMaxBytes = 65536, historySeconds = 1),
            )
            val rows = List(6) {
                val row = outboxEvent(room)
                row.copy(payload = row.payload.dropLast(1) + ",\"padding\":\"${"x".repeat(22000)}\"}")
            }
            rows.forEach(publisher::publish)
            val key = "messenger:{$room}:stream"
            val retained = redis.opsForStream<String, String>().range(key, Range.unbounded())!!
            assertEquals(
                rows.takeLast(2)
                    .map {
                        it.payload
                    },
                retained.map {
                    it.value["event"]
                },
            )
            assertTrue(
                retained.sumOf {
                    it.value.getValue("event").toByteArray().size
                } <= 65536,
            )
            assertEquals(
                retained.sumOf {
                    it.value.getValue("event").toByteArray().size
                }.toString(),
                redis.opsForValue().get("messenger:{$room}:history-bytes"),
            )
            val small = List(6) {
                outboxEvent(room)
            }
            small.forEach(publisher::publish)
            assertEquals(
                small.takeLast(3)
                    .map {
                        it.payload
                    },
                redis.opsForStream<String, String>().range(key, Range.unbounded())!!.map {
                    it.value["event"]
                },
            )
            Thread.sleep(1100)
            val latest = outboxEvent(room)
            publisher.publish(latest)
            assertEquals(
                listOf(latest.payload),
                redis.opsForStream<String, String>().range(key, Range.unbounded())!!.map {
                    it.value["event"]
                },
            )
            assertTrue(redis.getExpire("messenger:{$room}:history-bytes") in 1L..3600L)
        }
    }

    @Test
    fun `late group publications cannot append behind a newer prefix`() {
        withRedis { factory ->
            val room = "group:test-${newId()}"
            val rows = List(3) {
                outboxEvent(room).copy(groupPublicationOrder = 9007199254740993L + it)
            }
            val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))
            val mapper = JsonMapper.builder().build()
            withLiveMessages(factory, room) { messages ->
                rows.forEach {
                    publisher.publish(it)
                    assertEquals(
                        it.id.value,
                        mapper.readTree(checkNotNull(messages.poll(3, TimeUnit.SECONDS))).path("event").path("eventId").stringValue(),
                    )
                }
                publisher.publish(rows[0])
                publisher.publish(rows[1])
                assertEquals(null, messages.poll(200, TimeUnit.MILLISECONDS))
                val last = outboxEvent(room).copy(groupPublicationOrder = Long.MAX_VALUE)
                publisher.publish(last)
                assertEquals(
                    last.id.value,
                    mapper.readTree(checkNotNull(messages.poll(3, TimeUnit.SECONDS))).path("event").path("eventId").stringValue(),
                )
                val history = StringRedisTemplate(
                    factory,
                ).opsForStream<String, String>().range("messenger:{$room}:stream", Range.unbounded())!!
                assertEquals(
                    (rows + last).map {
                        it.payload
                    },
                    history.map {
                        it.value["event"]
                    },
                )
            }
        }
    }

    @Test
    fun `shared fixtures preserve live types and bodyless replay types`() {
        withRedis { factory ->
            val redis = StringRedisTemplate(factory)
            val mapper = JsonMapper.builder().build()
            val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))
            val fixtures =
                listOf("chat-created", "member-removed", "membership-changed", "message-saved", "send-rejected", "session-revoked")
            for (name in fixtures) {
                val event = mapper.readTree(Path.of("../../contracts/fixtures/valid/$name.json").readText()) as ObjectNode
                val room = "${event.path("room").stringValue().substringBefore(':')}:${newId()}"
                event.put("room", room)
                val payload = mapper.writeValueAsString(event)
                val replay = if (event.path("type").stringValue() == "message_saved") {
                    mapper.writeValueAsString(
                        mapOf(
                            "type" to "history_changed",
                            "version" to 1,
                            "eventId" to event.path("eventId").stringValue(),
                            "room" to room,
                            "chatId" to event.path("chatId").stringValue(),
                            "sequence" to event.path("sequence").stringValue(),
                            "seq" to event.path("sequence").stringValue(),
                        ),
                    )
                } else {
                    payload
                }
                val message = OutboxMessage(EventId(event.path("eventId").stringValue()), room, payload, replayPayload = replay)

                withLiveMessages(factory, room) { messages ->
                    publisher.publish(message)

                    val envelope = mapper.readTree(checkNotNull(messages.poll(3, TimeUnit.SECONDS)))
                    val history = redis.opsForStream<String, String>().range("messenger:{$room}:stream", Range.unbounded())!!
                    assertEquals(event, envelope.path("event"), name)
                    assertEquals(
                        listOf(replay),
                        history.map {
                            it.value["event"]
                        },
                        name,
                    )
                    assertEquals(history.single().id.value, envelope.path("streamId").stringValue(), name)
                    assertEquals(redis.opsForValue().get("messenger:{$room}:epoch"), envelope.path("epoch").stringValue(), name)
                    assertEquals("", envelope.path("previousStreamId").stringValue(), name)
                    assertTrue(redis.getExpire("messenger:{$room}:stream") in 1L..3600L)
                    assertTrue(redis.getExpire("messenger:{$room}:epoch") in 1L..3600L)
                }
            }
        }
    }

    @Test
    fun `script cache loss preserves continuity and missing history starts a new epoch`() {
        withRedis { factory ->
            val room = "user:test-${newId()}"
            val redis = StringRedisTemplate(factory)
            val mapper = JsonMapper.builder().build()
            val publisher = roomPublisher(ReactiveStringRedisTemplate(factory))

            withLiveMessages(factory, room) { messages ->
                publisher.publish(outboxEvent(room))
                val first = mapper.readTree(checkNotNull(messages.poll(3, TimeUnit.SECONDS)))

                factory.connection.use {
                    it.scriptingCommands().scriptFlush()
                }
                publisher.publish(outboxEvent(room))
                val second = mapper.readTree(checkNotNull(messages.poll(3, TimeUnit.SECONDS)))

                assertEquals(first.path("epoch"), second.path("epoch"))
                assertEquals(first.path("streamId"), second.path("previousStreamId"))

                redis.delete("messenger:{$room}:history-bytes")
                publisher.publish(outboxEvent(room))
                val migrated = mapper.readTree(checkNotNull(messages.poll(3, TimeUnit.SECONDS)))
                assertTrue(migrated.path("epoch") != second.path("epoch"))
                assertEquals("", migrated.path("previousStreamId").stringValue())
                assertEquals(1L, redis.opsForStream<String, String>().size("messenger:{$room}:stream"))

                redis.delete("messenger:{$room}:stream")
                publisher.publish(outboxEvent(room))
                val reset = mapper.readTree(checkNotNull(messages.poll(3, TimeUnit.SECONDS)))

                assertTrue(reset.path("epoch") != second.path("epoch"))
                assertEquals("", reset.path("previousStreamId").stringValue())
                assertEquals(redis.opsForValue().get("messenger:{$room}:epoch"), reset.path("epoch").stringValue())
            }
        }
    }

    @Test
    fun `mismatched event identity or room fails before Redis changes`() {
        withRedis { factory ->
            val wrongRoom = outboxEvent().copy(room = "group:test-${newId()}")
            val wrongIdentity = outboxEvent().copy(id = EventId(newId()))
            val rows = listOf(wrongRoom, wrongIdentity)
            val repository = MemoryOutbox(initial = rows)
            val publisher = roomPublisher(redis = ReactiveStringRedisTemplate(factory))
            rows.zip(listOf("event room mismatch", "event identity mismatch"))
                .forEach { (row, reason) ->
                    val failure = assertThrows(RuntimeException::class.java) {
                        publisher.publish(row)
                    }
                    assertTrue(
                        generateSequence<Throwable>(failure) {
                            it.cause
                        }
                            .any {
                                it.message?.contains(reason) == true
                            },
                    )
                }
            val service = OutboxPublicationService(
                outboxClaimRepository = repository,
                tx = outboxTransactions(),
                outboxEventPublisher = publisher,
                metrics = OutboxMetrics(SimpleMeterRegistry(), Clock.systemUTC()),
                clock = Clock.systemUTC(),
                properties = OutboxPublisherProperties(),
            )

            assertEquals(0, service.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
            assertEquals(rows, repository.remaining())
            val redis = StringRedisTemplate(factory)
            rows.forEach { row ->
                assertEquals(false, redis.hasKey("messenger:{${row.room}}:stream"))
                assertEquals(false, redis.hasKey("messenger:{${row.room}}:epoch"))
            }
        }
    }

    @Test
    fun `independent rooms publish while another room awaits transport capacity`() {
        withRedis { factory ->
            val started = CountDownLatch(2)
            val connections = object : ReactiveRedisConnectionFactory by factory {
                override fun getReactiveConnection(): ReactiveRedisConnection {
                    started.countDown()
                    check(started.await(1, TimeUnit.SECONDS)) {
                        "Independent publication did not start"
                    }
                    return factory.reactiveConnection
                }
            }
            val rows = listOf(outboxEvent(), outboxEvent())
            val repository = MemoryOutbox(initial = rows)
            val publisher = roomPublisher(redis = ReactiveStringRedisTemplate(connections))
            val service = OutboxPublicationService(
                outboxClaimRepository = repository,
                tx = outboxTransactions(),
                outboxEventPublisher = publisher,
                metrics = OutboxMetrics(SimpleMeterRegistry(), Clock.systemUTC()),
                clock = Clock.systemUTC(),
                properties = OutboxPublisherProperties(),
            )

            assertEquals(2, service.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
            assertEquals(emptyList<OutboxMessage>(), repository.remaining())
            val redis = StringRedisTemplate(factory)
            rows.forEach { row ->
                val history = redis.opsForStream<String, String>().range("messenger:{${row.room}}:stream", Range.unbounded())!!
                assertEquals(
                    listOf(row.payload),
                    history.map {
                        it.value["event"]
                    },
                )
            }
        }
    }

    @Test
    fun `events from one room keep their order while other rooms publish`() {
        withRedis { factory ->
            val room = "user:test-${newId()}"
            val ordered = List(8) {
                outboxEvent(targetRoom = room)
            }
            val rows = ordered + List(8) {
                outboxEvent()
            }
            val repository = MemoryOutbox(initial = rows)
            val redis = StringRedisTemplate(factory)
            val service = OutboxPublicationService(
                outboxClaimRepository = repository,
                tx = outboxTransactions(),
                outboxEventPublisher = roomPublisher(redis = ReactiveStringRedisTemplate(factory)),
                metrics = OutboxMetrics(SimpleMeterRegistry(), Clock.systemUTC()),
                clock = Clock.systemUTC(),
                properties = OutboxPublisherProperties(),
            )

            assertEquals(16, service.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
            val history = redis.opsForStream<String, String>().range("messenger:{$room}:stream", Range.unbounded())!!
            assertEquals(
                ordered.map {
                    it.payload
                },
                history.map {
                    it.value["event"]
                },
            )
        }
    }

    @Test
    fun `failed publication retains its room events while successful rooms complete`() {
        withRedis { factory ->
            val failed = outboxEvent(targetRoom = "user:test-${newId()}").copy(payload = "{")
            val later = outboxEvent(targetRoom = failed.room)
            val healthy = outboxEvent()
            val repository = MemoryOutbox(initial = listOf(failed, later, healthy))
            val redis = StringRedisTemplate(factory)
            val service = OutboxPublicationService(
                outboxClaimRepository = repository,
                tx = outboxTransactions(),
                outboxEventPublisher = roomPublisher(redis = ReactiveStringRedisTemplate(factory)),
                metrics = OutboxMetrics(SimpleMeterRegistry(), Clock.systemUTC()),
                clock = Clock.systemUTC(),
                properties = OutboxPublisherProperties(),
            )

            assertEquals(1, service.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
            assertEquals(listOf(failed, later), repository.remaining())
            assertEquals(false, redis.hasKey("messenger:{${failed.room}}:stream"))
        }
    }

    @Test
    fun `publication claim fits its configured event byte budget`() {
        withRedis { factory ->
            val rows = listOf(outboxEvent(), outboxEvent())
            val repository = MemoryOutbox(initial = rows)
            val properties = OutboxPublisherProperties(batchBytes = 65536)
            val service = OutboxPublicationService(
                outboxClaimRepository = repository,
                tx = outboxTransactions(),
                outboxEventPublisher = roomPublisher(redis = ReactiveStringRedisTemplate(factory)),
                metrics = OutboxMetrics(SimpleMeterRegistry(), Clock.systemUTC()),
                clock = Clock.systemUTC(),
                properties = properties,
            )

            assertEquals(1, service.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO, properties))
            assertEquals(listOf(rows[1]), repository.remaining())
            assertEquals(1, service.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO, properties))
            assertEquals(emptyList<OutboxMessage>(), repository.remaining())
        }
    }

    @Test
    fun `publication deadline covers connection acquisition without publishing after cancellation`() {
        withRedis { factory ->
            val started = CountDownLatch(1)
            val release = CountDownLatch(1)
            val acquired = CountDownLatch(1)
            val connections = object : ReactiveRedisConnectionFactory by factory {
                override fun getReactiveConnection(): ReactiveRedisConnection {
                    started.countDown()
                    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
                    while (release.count > 0) {
                        runCatching {
                            check(release.await(deadline - System.nanoTime(), TimeUnit.NANOSECONDS)) {
                                "Connection acquisition was not released"
                            }
                        }
                            .onFailure { error ->
                                if (error !is InterruptedException) {
                                    throw error
                                }
                            }
                    }
                    return factory.reactiveConnection.also {
                        acquired.countDown()
                    }
                }
            }
            val row = outboxEvent()
            val repository = MemoryOutbox(initial = listOf(row))
            val publisher = roomPublisher(redis = ReactiveStringRedisTemplate(connections), timeout = Duration.ofMillis(100))
            val service = OutboxPublicationService(
                outboxClaimRepository = repository,
                tx = outboxTransactions(),
                outboxEventPublisher = publisher,
                metrics = OutboxMetrics(SimpleMeterRegistry(), Clock.systemUTC()),
                clock = Clock.systemUTC(),
                properties = OutboxPublisherProperties(lease = Duration.ofSeconds(5), publishTimeout = Duration.ofMillis(100)),
            )

            val before = System.nanoTime()
            try {
                assertEquals(0, service.publishAndWait(OutboxClaimTrigger.NOTIFIED, Duration.ZERO))
                assertTrue(System.nanoTime() - before < TimeUnit.MILLISECONDS.toNanos(750))
                assertTrue(started.await(1, TimeUnit.SECONDS))
                assertEquals(listOf(row), repository.remaining())
            } finally {
                release.countDown()
                publisher.close()
                publishers.remove(publisher)
            }
            assertTrue(acquired.await(1, TimeUnit.SECONDS))
            assertEquals(false, StringRedisTemplate(factory).hasKey("messenger:{${row.room}}:stream"))
        }
    }

    private fun roomPublisher(
        redis: ReactiveStringRedisTemplate,
        timeout: Duration = Duration.ofSeconds(1),
        properties: RedisRoomProperties = RedisRoomProperties(),
        chatRepository: ChatRepository = mock(ChatRepository::class.java),
    ): RoomEventPublisher =
        RoomEventPublisher(
            redis = redis,
            properties = properties,
            outboxPublisherProperties = OutboxPublisherProperties(publishTimeout = timeout),
            mapper = JsonMapper.builder()
                .changeDefaultPropertyInclusion {
                    it.withValueInclusion(JsonInclude.Include.NON_NULL)
                }.build(),
            publicationHydration = PublicationHydration(
                mock(MessageRepository::class.java),
                mock(UserRepository::class.java),
                JsonMapper.builder().build(),
                PublicationHydrationMetrics(SimpleMeterRegistry()),
            ),
            chatRepository = chatRepository,
            protection = MessageProtection.plaintext,
            presenceRedis = PresenceRedis.of(RedisPresenceProperties(), redis, mock(ClientResources::class.java)),
        )
            .also {
                publishers.add(it)
            }

    private fun withLiveMessages(
        factory: LettuceConnectionFactory,
        vararg rooms: String,
        action: (LinkedBlockingQueue<String>) -> Unit,
    ) {
        (factory.nativeClient as RedisClient).connectPubSub()
            .use { connection ->
                val messages = LinkedBlockingQueue<String>()
                connection.addListener(
                    object : RedisPubSubAdapter<String, String>() {
                        override fun smessage(
                            shardChannel: String,
                            message: String,
                        ) {
                            messages.add(message)
                        }
                    },
                )
                rooms.forEach {
                    connection.sync().ssubscribe("messenger:{$it}:live")
                }
                action(messages)
            }
    }

    private fun withShardMessages(
        factory: LettuceConnectionFactory,
        vararg channels: String,
        action: (LinkedBlockingQueue<Pair<String, String>>) -> Unit,
    ) {
        (factory.nativeClient as RedisClient).connectPubSub()
            .use { connection ->
                val messages = LinkedBlockingQueue<Pair<String, String>>()
                connection.addListener(
                    object : RedisPubSubAdapter<String, String>() {
                        override fun smessage(
                            shardChannel: String,
                            message: String,
                        ) {
                            messages.add(shardChannel to message)
                        }
                    },
                )
                connection.sync().ssubscribe(*channels)
                action(messages)
            }
    }

    private fun withRedis(
        action: (LettuceConnectionFactory) -> Unit,
    ) {
        val raw = System.getenv("REDIS_TEST_URL")
        assumeTrue(!raw.isNullOrBlank(), "REDIS_TEST_URL is not set")
        val address = URI(raw!!)
        val configuration = RedisStandaloneConfiguration(
            address.host,
            if (address.port < 0) {
                6379
            } else {
                address.port
            },
        )
        val client = LettuceClientConfiguration.builder().commandTimeout(Duration.ofMillis(250)).build()
        val factory = LettuceConnectionFactory(configuration, client)
        factory.afterPropertiesSet()
        factory.start()
        factory.initConnection()
        try {
            action(factory)
        } finally {
            publishers.forEach {
                it.close()
            }
            factory.destroy()
        }
    }
}
