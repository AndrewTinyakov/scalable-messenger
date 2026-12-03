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
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

internal class OutboxWakeupListener(
    private val connections: OutboxListenConnections,
    private val wakeup: OutboxWakeup,
    private val properties: OutboxPublisherProperties,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val thread = Thread.ofPlatform().name("outbox-listener").daemon(true).unstarted(::run)
    private val watchdog = Executors.newSingleThreadScheduledExecutor { task ->
        Thread.ofPlatform().name("outbox-listener-watchdog").daemon(true).unstarted(task)
    }
    private val readDeadline = properties.pollInterval + properties.listenTimeout.multipliedBy(2)

    @Volatile
    private var stopping = false

    @Volatile
    private var connection: Connection? = null

    fun start() {
        thread.start()
    }

    fun stop() {
        stopping = true
        connection?.let(::abort)
        thread.interrupt()
        var interrupted = false
        while (thread.isAlive) {
            try {
                thread.join()
            } catch (_: InterruptedException) {
                interrupted = true
            }
        }
        watchdog.shutdownNow()
        if (interrupted) Thread.currentThread().interrupt()
    }

    private fun run() {
        while (!stopping) {
            try {
                connections.open().use { opened ->
                    connection = opened
                    if (!stopping) listen(opened)
                }
            } catch (_: InterruptedException) {
                return
            } catch (error: Exception) {
                if (stopping) return
                logger.warn("Outbox listen connection failed; claims continue on the poll interval", error)
                try {
                    Thread.sleep(properties.pollInterval)
                } catch (_: InterruptedException) {
                    return
                }
            } finally {
                connection = null
            }
        }
    }

    private fun listen(connection: Connection) {
        bounded(connection) {
            connection.autoCommit = true
            PostgresStatements.execute(connection, PostgresStatements.listen(DSL.name(OUTBOX_WAKEUP_CHANNEL)))
        }
        wakeup.signal()
        val postgres = connection.unwrap(PGConnection::class.java)
        val validationSeconds = properties.listenTimeout.toSeconds().toInt()
        var verifiedAt = System.nanoTime()
        while (!stopping) {
            val notifications = bounded(connection) { postgres.getNotifications(properties.pollInterval.toMillis().toInt()) }
            if (!notifications.isNullOrEmpty()) {
                wakeup.signal()
                verifiedAt = System.nanoTime()
            } else if (Duration.ofNanos(System.nanoTime() - verifiedAt) >= properties.listenTimeout && !stopping) {
                check(bounded(connection) { connection.isValid(validationSeconds) }) { "Outbox listen connection stopped responding" }
                verifiedAt = System.nanoTime()
            }
        }
    }

    private fun <T> bounded(connection: Connection, action: () -> T): T {
        val deadline = watchdog.schedule({ abort(connection) }, readDeadline.toMillis(), TimeUnit.MILLISECONDS)
        try {
            return action()
        } finally {
            deadline.cancel(false)
        }
    }

    private fun abort(connection: Connection) {
        try {
            connection.abort(Runnable::run)
        } catch (error: SQLException) {
            logger.debug("Outbox listen connection abort failed", error)
        }
    }
}
