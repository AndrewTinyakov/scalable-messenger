package com.andrewtinyakov.messenger.infrastructure.outbox

import io.lettuce.core.RedisClient
import io.lettuce.core.cluster.RedisClusterClient
import io.lettuce.core.pubsub.RedisPubSubAdapter
import io.lettuce.core.pubsub.StatefulRedisPubSubConnection
import jakarta.annotation.PreDestroy
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory
import org.springframework.stereotype.Component
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

@Component
@ConditionalOnProperty("messenger.buckets.enabled")
class BucketSubscriptions(
    private val connections: LettuceConnectionFactory,
    private val properties: BucketProperties,
) {
    @Volatile
    var signal: (() -> Unit)? = null
    private var active = emptySet<Int>()
    private var connection: StatefulRedisPubSubConnection<String, String>? = null

    @Synchronized
    fun follow(
        buckets: Set<Int>,
    ) {
        if (active == buckets && connection?.isOpen == true) {
            return
        }
        runCatching {
            val client = connection ?: connect()
                .also {
                    connection = it
                }
            val commands = client.async()
            val changes = (active - buckets).map {
                commands.sunsubscribe(OutboxBuckets.channel(it))
            } +
                (buckets - active).map {
                    commands.ssubscribe(OutboxBuckets.channel(it))
                }
            CompletableFuture.allOf(
                *changes.map {
                    it.toCompletableFuture()
                }.toTypedArray(),
            )
                .get(properties.refresh.toMillis(), TimeUnit.MILLISECONDS)
            active = buckets
            signal?.invoke()
        }
            .onFailure {
                close()
            }.getOrThrow()
    }

    private fun connect(): StatefulRedisPubSubConnection<String, String> {
        val connection = when (val client = connections.nativeClient) {
            is RedisClusterClient -> client.connectPubSub()
            is RedisClient -> client.connectPubSub()
            else -> error("Unsupported Redis connection")
        }
        connection.addListener(object : RedisPubSubAdapter<String, String>() {
            override fun smessage(
                channel: String,
                message: String,
            ) {
                signal?.invoke()
            }
        })
        return connection
    }

    @PreDestroy
    @Synchronized
    fun close() {
        active = emptySet()
        connection?.close()
        connection = null
    }
}
