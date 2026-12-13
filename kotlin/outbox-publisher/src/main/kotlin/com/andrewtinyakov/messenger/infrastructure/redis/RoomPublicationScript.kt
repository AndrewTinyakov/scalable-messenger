package com.andrewtinyakov.messenger.infrastructure.redis

import com.andrewtinyakov.messenger.generated.messaging.event.LatestChatActivityV1
import com.andrewtinyakov.messenger.generated.messaging.event.LatestControl
import com.andrewtinyakov.messenger.generated.messaging.event.LatestPublicationV1
import com.andrewtinyakov.messenger.generated.messaging.event.RoomEventType
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxMessage
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import org.springframework.core.io.ClassPathResource
import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.data.redis.core.script.DefaultRedisScript
import reactor.core.publisher.Flux
import reactor.core.publisher.Mono
import reactor.core.scheduler.Schedulers
import tools.jackson.databind.ObjectMapper
import java.util.UUID

private const val MAX_ROOM_LENGTH = 96
private const val MAX_REVOKED_PER_MESSAGE = 500

private const val REVOCATION_CONCURRENCY = 64

internal class RoomPublicationScript(
    private val redis: ReactiveStringRedisTemplate,
    private val presenceRedis: ReactiveStringRedisTemplate,
    private val mapper: ObjectMapper,
    private val properties: RedisRoomProperties,
    private val protection: MessageProtection,
    private val groupMembers: (chatId: String) -> List<String>,
) {
    init {
        protection.requireTransport()
    }

    private val script = DefaultRedisScript<String>()
        .apply {
            setLocation(ClassPathResource("redis/publish-room-event.lua"))
            resultType = String::class.java
        }
    private val livePublishScript = DefaultRedisScript<Long>("return redis.call('SPUBLISH',KEYS[1],ARGV[1])", Long::class.java)
    private val streamIdPattern = Regex("[0-9]+-[0-9]+")

    fun publish(
        message: OutboxMessage,
    ): Mono<String> {
        require(message.room.length <= MAX_ROOM_LENGTH)
        require(
            message.room.none {
                it.isWhitespace() || it == '{' || it == '}'
            },
        )
        return appendAndPublish(message, publicationOptions(message), latestPublication(message))
            .flatMap { streamId ->
                publishPresenceRevocation(message).thenReturn(streamId)
            }
    }

    private fun publicationOptions(
        message: OutboxMessage,
    ) = RoomPublicationOptions(
        version = 1,
        room = message.room,
        eventId = message.id.value,
        epoch = UUID.randomUUID(),
        historyMaxLength = properties.historyMaxLength,
        historyMaxBytes = properties.historyMaxBytes,
        historySeconds = properties.historySeconds,
        idleTtlSeconds = properties.idleTtlSeconds,
        generation = message.fence?.generation?.toString(),
        expiresAtMs = message.fence?.expiresAtMs,
        groupPublicationOrder = message.groupPublicationOrder?.also {
            require(it > 0)
        }?.toString(),
    )

    private fun appendAndPublish(
        message: OutboxMessage,
        options: RoomPublicationOptions,
        latest: String?,
    ): Mono<String> {
        val prefix = "messenger:{${message.room}}"
        val keys = listOf("$prefix:stream", "$prefix:epoch", "$prefix:live", "$prefix:history-bytes", "$prefix:latest", "$prefix:seen")
        val event = protection.sealPublication("live:${message.room}", message.payload)
            ?.let {
                mapper.writeValueAsString(mapOf("room" to message.room, "eventId" to message.id.value, "sealed" to it))
            } ?: message.payload
        val compact = latest?.let { json ->
            protection.sealPublication("latest:${message.room}", json)
                ?.let {
                    mapper.writeValueAsString(mapOf("sealed" to it))
                } ?: json
        }
        val arguments = listOf(event, mapper.writeValueAsString(options), message.replayPayload ?: message.payload)
        return redis.execute(
            script,
            keys,
            if (compact == null) {
                arguments
            } else {
                arguments + compact
            },
        ).single()
            .doOnNext {
                check(streamIdPattern.matches(it)) {
                    "Redis returned an invalid stream ID"
                }
            }
    }

    private fun latestPublication(
        message: OutboxMessage,
    ): String? {
        if (!RoomAddress.isGroup(message.room)) {
            return null
        }
        message.latestPayload?.let {
            return it
        }
        val event = mapper.readTree(message.payload)
        val publication = when (event.path("type").asString()) {
            RoomEventType.MESSAGE_SAVED.value -> LatestPublicationV1(
                data = LatestChatActivityV1(chatId = event.path("chatId").asString(), sequence = event.path("sequence").asString()),
            )

            RoomEventType.MEMBER_REMOVED.value -> LatestPublicationV1(
                control = LatestControl.REVOKE,
                userIds = listOf(event.path("memberId").asString()),
            )

            RoomEventType.CHAT_DELETED.value -> LatestPublicationV1(control = LatestControl.CLOSE)

            RoomEventType.HISTORY_CHANGED.value if event.hasNonNull("seq") -> LatestPublicationV1(stale = true)

            else -> LatestPublicationV1()
        }
        return mapper.writeValueAsString(publication)
    }

    private fun publishPresenceRevocation(
        message: OutboxMessage,
    ): Mono<Void> = revokedUsers(message)
        .flatMapMany { users ->
            Flux.fromIterable(users.groupBy(PresenceBuckets::of).entries)
                .concatMapIterable { (bucket, ids) ->
                    ids.chunked(MAX_REVOKED_PER_MESSAGE)
                        .map {
                            bucket to it
                        }
                }
                .flatMap({ (bucket, ids) ->
                    presenceRedis.execute(
                        livePublishScript,
                        listOf(PresenceBuckets.channel(bucket)),
                        listOf(mapper.writeValueAsString(mapOf("r" to ids))),
                    )
                }, REVOCATION_CONCURRENCY)
        }.then()

    private fun revokedUsers(
        message: OutboxMessage,
    ): Mono<List<String>> {
        val event = mapper.readTree(message.payload)
        val type = event.path("type").asString()
        return when {
            type == RoomEventType.MEMBER_REMOVED.value && !RoomAddress.isGroup(message.room) -> {
                Mono.just(listOf(event.path("memberId").asString()))
            }

            type == RoomEventType.CHAT_DELETED.value && RoomAddress.isGroup(message.room) -> {
                Mono.fromCallable {
                    groupMembers(event.path("chatId").asString())
                }.subscribeOn(Schedulers.boundedElastic())
            }

            else -> {
                Mono.empty()
            }
        }
    }
}
