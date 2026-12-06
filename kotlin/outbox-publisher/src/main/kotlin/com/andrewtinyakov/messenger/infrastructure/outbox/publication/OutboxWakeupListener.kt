package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.database.PostgresStatements
import com.andrewtinyakov.messenger.infrastructure.outbox.OUTBOX_WAKEUP_CHANNEL
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.jooq.impl.DSL
import org.postgresql.PGConnection
import org.slf4j.LoggerFactory
import java.sql.Connection
import java.sql.SQLException
import java.time.Duration
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

internal class OutboxWakeupListener(
    private val connections: OutboxListenConnections,
    private val wakeup: OutboxWakeup,
    private val properties: OutboxPublisherProperties,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val thread = Thread.ofPlatform().name("outbox-listener").daemon(true).unstarted(::run)
    private val watchdog = ScheduledThreadPoolExecutor(1) { task ->
        Thread.ofPlatform().name("outbox-listener-watchdog").daemon(true).unstarted(task)
    }
        .apply {
            removeOnCancelPolicy = true
        }
    private val readDeadline = properties.pollInterval + properties.listenTimeout.multipliedBy(2)

    private val state = AtomicReference<OutboxListenerState>(OutboxListenerState.Disconnected)

    private val stopping: Boolean
        get() = state.get() == OutboxListenerState.Stopping

    fun start() {
        thread.start()
    }

    fun stop() {
        (state.getAndSet(OutboxListenerState.Stopping) as? OutboxListenerState.Connected)?.let {
            abort(it.connection)
        }
        thread.interrupt()
        var interrupted = false
        while (thread.isAlive) {
            runCatching {
                thread.join()
            }
                .onFailure { error ->
                    if (error !is InterruptedException) {
                        throw error
                    }
                    interrupted = true
                }
        }
        watchdog.shutdownNow()
        if (interrupted) {
            Thread.currentThread().interrupt()
        }
    }

    private fun run() {
        while (!stopping) {
            runCatching {
                connections.open()
                    .use { opened ->
                        val attached = OutboxListenerState.Connected(opened)
                        if (state.compareAndSet(OutboxListenerState.Disconnected, attached)) {
                            try {
                                listen(opened)
                            } finally {
                                state.compareAndSet(attached, OutboxListenerState.Disconnected)
                            }
                        }
                    }
            }
                .onFailure { error ->
                    if (error is InterruptedException) {
                        return
                    }
                    if (error !is Exception) {
                        throw error
                    }
                    if (stopping) {
                        return
                    }
                    logger.warn("Outbox listen connection failed; claims continue on the poll interval", error)
                    runCatching {
                        Thread.sleep(properties.pollInterval)
                    }
                        .onFailure { retryError ->
                            if (retryError !is InterruptedException) {
                                throw retryError
                            }
                            return
                        }
                }
        }
    }

    private fun listen(
        connection: Connection,
    ) {
        bounded(connection) {
            connection.autoCommit = true
            PostgresStatements.execute(connection, PostgresStatements.listen(DSL.name(OUTBOX_WAKEUP_CHANNEL)))
        }
        wakeup.signal()
        val postgres = connection.unwrap(PGConnection::class.java)
        val validationSeconds = properties.listenTimeout.toSeconds().toInt()
        var verifiedAt = System.nanoTime()
        while (!stopping) {
            val notifications = bounded(connection) {
                postgres.getNotifications(properties.pollInterval.toMillis().toInt())
            }
            if (!notifications.isNullOrEmpty()) {
                wakeup.signal()
                verifiedAt = System.nanoTime()
            } else if (Duration.ofNanos(System.nanoTime() - verifiedAt) >= properties.listenTimeout && !stopping) {
                check(
                    bounded(connection) {
                        connection.isValid(validationSeconds)
                    },
                ) {
                    "Outbox listen connection stopped responding"
                }
                verifiedAt = System.nanoTime()
            }
        }
    }

    private fun <T> bounded(
        connection: Connection,
        action: () -> T,
    ): T {
        val deadline = watchdog.schedule({ abort(connection) }, readDeadline.toMillis(), TimeUnit.MILLISECONDS)
        try {
            return action()
        } finally {
            deadline.cancel(false)
        }
    }

    private fun abort(
        connection: Connection,
    ) {
        runCatching {
            connection.abort(Runnable::run)
        }
            .onFailure { error ->
                if (error !is SQLException) {
                    throw error
                }
                logger.debug("Outbox listen connection abort failed", error)
            }
    }
}
