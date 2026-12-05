package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.io.TempDir
import org.junit.jupiter.api.parallel.ResourceLock
import org.junit.jupiter.api.parallel.Resources
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.CsvSource
import org.postgresql.PGEnvironment
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Path
import java.sql.SQLException
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.io.path.writeText

class OutboxListenConfigurationTests {
    @ParameterizedTest
    @CsvSource("user=listener%2Drole&,listener-role", "'',messenger")
    @ResourceLock(Resources.SYSTEM_PROPERTIES)
    fun `a stalled login uses JDBC credential precedence and the configured timeout`(
        urlCredentials: String,
        expectedUser: String,
        @TempDir tempDir: Path,
    ) {
        val serviceFile = tempDir.resolve("pg_service.conf")
        serviceFile.writeText("[listener]\nuser=service-role\npassword=service-password\n")
        val serviceProperty = PGEnvironment.ORG_POSTGRESQL_PGSERVICEFILE.getName()
        val previousServiceFile = System.setProperty(serviceProperty, serviceFile.toString())
        try {
            assertStalledLogin(urlCredentials, expectedUser)
        } finally {
            if (previousServiceFile == null) {
                System.clearProperty(serviceProperty)
            } else {
                System.setProperty(serviceProperty, previousServiceFile)
            }
        }
    }

    private fun assertStalledLogin(
        urlCredentials: String,
        expectedUser: String,
    ) {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
            .use { server ->
                val connections = OutboxListenConfiguration().outboxListenConnections(
                    OutboxPublisherProperties(listenTimeout = Duration.ofSeconds(1)),
                    DataSourceProperties()
                        .apply {
                            url = "jdbc:postgresql://127.0.0.1:${server.localPort}/messenger" +
                                "?${urlCredentials}service=listener&sslmode=disable&loginTimeout=0&socketTimeout=0"
                            username = "messenger"
                            password = "messenger"
                        },
                )
                val startup = CompletableFuture<String>()
                val release = CountDownLatch(1)
                thread(isDaemon = true) {
                    runCatching {
                        server.accept()
                            .use { socket ->
                                socket.soTimeout = 5000
                                val input = DataInputStream(socket.getInputStream())
                                val packet = ByteArray(input.readInt() - Int.SIZE_BYTES)
                                input.readFully(packet)
                                startup.complete(String(packet, Charsets.ISO_8859_1))
                                release.await()
                            }
                    }.onFailure(startup::completeExceptionally)
                }
                try {
                    val outcome = CompletableFuture.supplyAsync {
                        runCatching {
                            connections.open().close()
                        }
                    }.get(5, TimeUnit.SECONDS)
                    assertInstanceOf(SQLException::class.java, outcome.exceptionOrNull())
                    val packet = startup.get(1, TimeUnit.SECONDS)
                    val user = packet.substringAfter("user\u0000", missingDelimiterValue = "").substringBefore('\u0000')
                    assertEquals(expectedUser, user)
                } finally {
                    release.countDown()
                }
            }
    }
}
