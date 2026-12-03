package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import java.net.ServerSocket
import java.net.Socket
import java.sql.SQLException
import java.time.Duration
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

class OutboxListenConfigurationTests {
    @Test
    fun `the configured listen timeout bounds a stalled login even when the URL disables it`() {
        ServerSocket(0).use { server ->
            val accepted = AtomicReference<Socket>()
            val acceptor = thread(isDaemon = true) { runCatching { accepted.set(server.accept()) } }
            val connections = OutboxListenConfiguration().outboxListenConnections(
                OutboxPublisherProperties(listenTimeout = Duration.ofSeconds(1)),
                DataSourceProperties().apply {
                    url = "jdbc:postgresql://127.0.0.1:${server.localPort}/messenger?loginTimeout=0&socketTimeout=0"
                    username = "messenger"
                    password = "messenger"
                },
            )
            val started = System.nanoTime()
            runCatching { connections.open() }.onSuccess { error("A stalled server cannot accept a login") }
                .onFailure { assertTrue(it is SQLException, it.toString()) }
            assertTrue(Duration.ofNanos(System.nanoTime() - started) < Duration.ofSeconds(5))
            acceptor.join(1000)
            accepted.get()?.close()
        }
    }
}
