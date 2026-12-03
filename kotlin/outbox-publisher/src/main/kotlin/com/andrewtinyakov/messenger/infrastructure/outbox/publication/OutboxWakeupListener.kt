package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.database.PostgresStatements
import com.andrewtinyakov.messenger.infrastructure.outbox.OUTBOX_WAKEUP_CHANNEL
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.jooq.impl.DSL
import org.postgresql.PGConnection
import org.slf4j.LoggerFactory
import java.sql.Connection

internal class OutboxWakeupListener(
    private val connections: OutboxListenConnections,
    private val wakeup: OutboxWakeup,
    private val properties: OutboxPublisherProperties,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    @Volatile
    private var thread: Thread? = null

    private val listening: Boolean
        get() = thread === Thread.currentThread()

    fun start() {
        val created = Thread.ofPlatform().name("outbox-listener").daemon(true).unstarted(::run)
        thread = created
        created.start()
    }

    fun stop() {
        val current = thread ?: return
        thread = null
        current.interrupt()
        try {
            current.join(properties.workerJoinTimeout)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    private fun run() {
        while (listening) {
            try {
                connections.open().use { connection ->
                    listen(connection)
                    wakeup.signal()
                    awaitNotifications(connection)
                }
            } catch (_: InterruptedException) {
                return
            } catch (error: Exception) {
                if (!listening) return
                logger.warn("Outbox listen connection failed; claims continue on the poll interval", error)
                try {
                    Thread.sleep(properties.pollInterval)
                } catch (_: InterruptedException) {
                    return
                }
            }
        }
    }

    private fun listen(connection: Connection) {
        connection.autoCommit = true
        PostgresStatements.execute(connection, PostgresStatements.listen(DSL.name(OUTBOX_WAKEUP_CHANNEL)))
    }

    private fun awaitNotifications(connection: Connection) {
        val postgres = connection.unwrap(PGConnection::class.java)
        val validationSeconds = properties.listenTimeout.toSeconds().toInt()
        while (listening) {
            val notifications = postgres.getNotifications(properties.pollInterval.toMillis().toInt())
            if (!notifications.isNullOrEmpty()) {
                wakeup.signal()
            } else {
                check(connection.isValid(validationSeconds)) { "Outbox listen connection stopped responding" }
            }
        }
    }
}
