package com.andrewtinyakov.messenger.shared.web

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.message.service.MessageHistoryService
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.test.context.TestPropertySource
import javax.sql.DataSource

@TestPropertySource(
    properties = [
        "spring.datasource.hikari.maximum-pool-size=2",
        "spring.datasource.hikari.connection-timeout=250",
    ],
)
class DatabasePoolTimeoutTests
    @Autowired
    constructor(
        private val chats: ChatService,
        private val history: MessageHistoryService,
        private val source: DataSource,
    ) : MessengerIntegrationTest() {
        @Test
        fun `an exhausted pool fails a read fast with a retryable service unavailable response`() {
            val owner = user("pool-timeout-owner")
            val member = user("pool-timeout-member")
            val chat = chats.createGroup(UserId(owner), "Pool timeout", listOf(UserId(member))).id
            val held = List(2) {
                source.connection
            }
            val started = System.nanoTime()
            val failure = runCatching {
                history.messages(ChatId(chat), UserId(owner), null, null, 10)
            }.exceptionOrNull()
            val waitedMillis = (System.nanoTime() - started) / 1_000_000
            held.forEach {
                it.close()
            }

            assertTrue(waitedMillis < 2_000, "waited $waitedMillis ms")
            val response = ApiExceptionHandler().handleDatabaseUnavailable(failure as Exception)
            assertEquals(503, response.statusCode.value())
            assertEquals("1", response.headers.getFirst("Retry-After"))
            assertEquals("SERVICE_UNAVAILABLE", response.body!!.properties?.get("code"))
            assertTrue(
                failure is org.springframework.dao.DataAccessResourceFailureException ||
                    failure is org.springframework.dao.TransientDataAccessResourceException ||
                    failure is org.springframework.transaction.CannotCreateTransactionException,
                failure.javaClass.name,
            )
        }
    }
