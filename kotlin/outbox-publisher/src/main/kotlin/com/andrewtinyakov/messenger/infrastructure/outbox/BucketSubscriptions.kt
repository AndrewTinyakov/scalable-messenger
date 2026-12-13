package com.andrewtinyakov.messenger.infrastructure.outbox

import io.lettuce.core.RedisChannelHandler
import io.lettuce.core.RedisClient
import io.lettuce.core.RedisConnectionStateListener
import io.lettuce.core.cluster.RedisClusterClient
import io.lettuce.core.pubsub.RedisPubSubAdapter
import io.lettuce.core.pubsub.StatefulRedisPubSubConnection
import jakarta.annotation.PreDestroy
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory
import org.springframework.stereotype.Component
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@Component
@ConditionalOnProperty("messenger.buckets.enabled")
class BucketSubscriptions(
    private val connections: LettuceConnectionFactory,
    private val properties: BucketProperties,
) {
    @Volatile
    var signal: (() -> Unit)? = null
    private val pending = mutableSetOf<Int>()

    internal fun drain(): Set<Int> = synchronized(pending) {
        pending.toSet()
            .also {
                pending.clear()
            }
    }

    private val resubscribe = AtomicBoolean()
    private val stateListener = object : RedisConnectionStateListener {
        override fun onRedisDisconnected(
            connection: RedisChannelHandler<*, *>,
        ) {
            if (connection is StatefulRedisPubSubConnection<*, *>) {
                resubscribe.set(true)
            }
        }
    }
    private var active = emptySet<Int>()
    private var connection: StatefulRedisPubSubConnection<String, String>? = null

    @Synchronized
    fun follow(
        buckets: Set<Int>,
    ) {
        if (connection?.isOpen == false) {
            close()
        }
        val restore = resubscribe.getAndSet(false)
        if (!restore && active == buckets && connection != null) {
            return
        }
        runCatching {
            val client = connection ?: connect()
                .also {
                    connection = it
                }
            val commands = client.async()
            val subscribe = if (restore) {
                buckets
            } else {
                buckets - active
            }
            val changes = (active - buckets).map {
                commands.sunsubscribe(OutboxBuckets.channel(it))
            } +
                subscribe.map {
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
        val client = checkNotNull(connections.nativeClient)
        val connection = when (client) {
            is RedisClusterClient -> client.connectPubSub()
            is RedisClient -> client.connectPubSub()
            else -> error("Unsupported Redis connection")
        }
        client.addListener(stateListener)
        connection.addListener(object : RedisPubSubAdapter<String, String>() {
            override fun sunsubscribed(
                shardChannel: String,
                count: Long,
            ) {
                resubscribe.set(true)
            }

            override fun smessage(
                channel: String,
                message: String,
            ) {
                val bucket = channel.substringAfterLast(':').toIntOrNull() ?: return
                if (bucket in 0 until OutboxBuckets.COUNT) {
                    synchronized(pending) {
                        pending.add(bucket)
                    }
                    signal?.invoke()
                }
            }
        })
        return connection
    }

    @PreDestroy
    @Synchronized
    fun close() {
        active = emptySet()
        val client = connection ?: return
        connection = null
        connections.nativeClient?.removeListener(stateListener)
        client.close()
    }
}
