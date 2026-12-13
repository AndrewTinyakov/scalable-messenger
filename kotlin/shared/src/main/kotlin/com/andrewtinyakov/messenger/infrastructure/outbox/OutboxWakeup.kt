package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.database.postgresFunction
import jakarta.annotation.PreDestroy
import org.jooq.SQLDialect
import org.jooq.impl.DSL
import org.jooq.impl.SQLDataType
import org.slf4j.LoggerFactory
import org.springframework.data.redis.core.StringRedisTemplate
import org.springframework.data.redis.core.script.DefaultRedisScript
import org.springframework.stereotype.Component
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.sql.DataSource

const val OUTBOX_WAKEUP_CHANNEL = "messenger_outbox"

@Component
class OutboxWakeup(
    private val dataSource: DataSource,
    private val buckets: BucketProperties,
    private val redis: StringRedisTemplate,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val requested = AtomicBoolean()
    private val executor = Executors.newSingleThreadExecutor(Thread.ofVirtual().name("outbox-wakeup").factory())

    private val pending = ConcurrentHashMap.newKeySet<Int>()
    private val publish = DefaultRedisScript<Long>("return redis.call('SPUBLISH', KEYS[1], '1')", Long::class.java)

    fun afterCommit(
        messages: Collection<OutboxMessage>,
    ) {
        val changed = messages.mapTo(mutableSetOf(), OutboxMessage::bucket)
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            signal(changed)
            return
        }
        TransactionSynchronizationManager.registerSynchronization(
            object : TransactionSynchronization {
                override fun afterCommit() = signal(changed)
            },
        )
    }

    private fun signal(
        changed: Set<Int>,
    ) {
        pending.addAll(changed)
        if (requested.compareAndSet(false, true)) {
            executor.execute(::notifyPublishers)
        }
    }

    private fun notifyPublishers() {
        val changed = pending.toSet()
        pending.removeAll(changed)
        requested.set(false)
        if (pending.isNotEmpty()) {
            signal(emptySet())
        }
        runCatching {
            if (buckets.enabled) {
                changed.forEach { bucket ->
                    redis.execute(publish, listOf(OutboxBuckets.channel(bucket)))
                }
                return@runCatching
            }
            dataSource.connection.use { connection ->
                connection.autoCommit = false
                DSL.using(connection, SQLDialect.POSTGRES).select(
                    postgresFunction("set_config", SQLDataType.CLOB, DSL.inline("synchronous_commit"), DSL.inline("off"), DSL.inline(true)),
                    postgresFunction("pg_notify", SQLDataType.OTHER, DSL.inline(OUTBOX_WAKEUP_CHANNEL), DSL.inline("")),
                ).fetch()
                connection.commit()
            }
        }
            .onFailure { error ->
                if (error !is Exception) {
                    throw error
                }
                logger.warn("Outbox wakeup failed; publishers will find the events on their next poll", error)
            }
    }

    @PreDestroy
    fun close() {
        executor.shutdown()
    }
}
