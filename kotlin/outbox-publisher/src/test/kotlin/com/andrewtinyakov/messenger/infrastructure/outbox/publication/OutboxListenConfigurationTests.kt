package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import java.net.ServerSocket
import java.net.Socket
import java.sql.SQLException
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class OutboxListenConfigurationTests {
    @Test
    fun `a stalled login is bounded by the listen timeout and keeps the URL's own credentials`() {
        ServerSocket(0).use { server ->
            val startup = CompletableFuture<String>()
            var accepted: Socket? = null
            thread(isDaemon = true) {
                runCatching {
                    val socket = server.accept().also { accepted = it }
                    val packet = ByteArray(512)
                    val read = socket.getInputStream().read(packet)
                    startup.complete(String(packet, 0, maxOf(read, 0), Charsets.ISO_8859_1))
                }.onFailure(startup::completeExceptionally)
            }
            val connections = OutboxListenConfiguration().outboxListenConnections(
                OutboxPublisherProperties(listenTimeout = Duration.ofSeconds(1)),
                DataSourceProperties().apply {
                    url = "jdbc:postgresql://127.0.0.1:${server.localPort}/messenger" +
                        "?user=listener&sslmode=disable&loginTimeout=0&socketTimeout=0"
                    username = "messenger"
                    password = "messenger"
                },
            )
            try {
                val outcome = CompletableFuture.supplyAsync { runCatching { connections.open() } }.get(5, TimeUnit.SECONDS)
                assertInstanceOf(SQLException::class.java, outcome.exceptionOrNull())
                assertTrue(startup.get(1, TimeUnit.SECONDS).contains("user\u0000listener\u0000"))
            } finally {
                accepted?.close()
            }
        }
    }
}
