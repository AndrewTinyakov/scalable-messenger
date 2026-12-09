package com.andrewtinyakov.messenger.shared.web

import com.andrewtinyakov.messenger.ApiApplication
import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.service.AuthenticationService
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import tools.jackson.databind.ObjectMapper
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import javax.sql.DataSource

@SpringBootTest(
    classes = [ApiApplication::class],
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = [
        "messenger.grpc.enabled=false",
        "spring.rabbitmq.dynamic=false",
        "spring.rabbitmq.listener.simple.auto-startup=false",
        "spring.datasource.hikari.maximum-pool-size=2",
        "spring.datasource.hikari.connection-timeout=250",
    ],
)
class DatabasePoolTimeoutTests
    @Autowired
    constructor(
        @Value($$"${local.server.port}") private val port: Int,
        private val authentication: AuthenticationService,
        private val chats: ChatService,
        private val source: DataSource,
        private val mapper: ObjectMapper,
    ) : MessengerIntegrationTest() {
        private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build()

        @Test
        fun `an exhausted pool fails a request fast with a retryable service unavailable response`() {
            val owner = authentication.register("pool_${newId()}", "long-demo-password")
            val member = user("pool-timeout-member")
            val chat = chats.createGroup(owner.user.id, "Pool timeout", listOf(UserId(member))).id
            val request = HttpRequest.newBuilder(URI.create("http://localhost:$port/api/v1/chats/$chat/messages"))
                .header("Cookie", "__Host-messenger_session=${owner.token.value}")
                .timeout(Duration.ofSeconds(10))
                .build()
            val held = List(2) {
                source.connection
            }
            val started = System.nanoTime()
            val response = runCatching {
                http.send(request, HttpResponse.BodyHandlers.ofString())
            }
            val waitedMillis = (System.nanoTime() - started) / 1_000_000
            held.forEach {
                it.close()
            }

            val unavailable = response.getOrThrow()
            assertEquals(503, unavailable.statusCode(), unavailable.body())
            assertEquals("1", unavailable.headers().firstValue("Retry-After").orElse(null))
            assertEquals("SERVICE_UNAVAILABLE", mapper.readTree(unavailable.body()).path("code").stringValue())
            assertTrue(waitedMillis < 2_000, "waited $waitedMillis ms")
            assertEquals(200, http.send(request, HttpResponse.BodyHandlers.ofString()).statusCode())
        }
    }
