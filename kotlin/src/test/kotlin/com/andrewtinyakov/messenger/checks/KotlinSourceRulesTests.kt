package com.andrewtinyakov.messenger.checks

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class KotlinSourceRulesTests {
    @Test
    fun `reports preconditions that combine conditions with and`() {
        val source =
            """
            fun validate(size: Int, name: String?) {
                require(size > 0 && size < 10)
                check((name != null && name.isNotBlank())) {
                    "name"
                }
                require(name == null || name.isNotBlank())
                require(size > 0)
            }
            """.trimIndent()

        assertEquals(
            listOf(
                "$MODEL:2:5: split require into one call per condition",
                "$MODEL:3:5: split check into one call per condition",
            ),
            violations(MODEL, source),
        )
    }

    @Test
    fun `reports escaped placeholders and accepts multi-dollar strings`() {
        val source =
            """
            val escaped = "\${'$'}{local.server.port}"
            val price = "\${'$'}5"
            val placeholder = $$"${'$'}{local.server.port}"
            """.trimIndent()

        assertEquals(
            listOf("$TEST:1:16: write the placeholder in a multi-dollar string"),
            violations(TEST, source),
        )
    }

    @Test
    fun `reports production value injection of application settings`() {
        val source =
            """
            class Settings(
                @Value($$"${'$'}{spring.application.name}") val application: String,
                @Value($$"${'$'}{messenger.chat.limit:10}") val limit: Int,
                @field:Value($$"${'$'}{spring.application.name}:${'$'}{messenger.chat.name}") val name: String,
            )
            """.trimIndent()

        assertEquals(
            listOf(
                "$CONFIG:3:5: bind application settings through a @ConfigurationProperties class",
                "$CONFIG:4:5: bind application settings through a @ConfigurationProperties class",
            ),
            violations(CONFIG, source),
        )
        assertEquals(emptyList<String>(), violations(TEST, source))
    }

    @Test
    fun `reports raw string identifiers in non-private repository functions`() {
        val source =
            """
            class JooqChatRepository(private val chatId: String) {
                fun find(chatId: String, memberIds: List<String>, typed: ChatId, name: String) = Unit
                private fun lock(chatId: String) = Unit
                fun load(
                    userId: kotlin.String?,
                    deviceIds: kotlin.collections.List<
                        String
                    >,
                ) {
                    fun row(messageId: String) = messageId
                    object {
                        fun hidden(chatId: String) = chatId
                    }
                    rows.map { chatId: String -> chatId }
                }
                fun nullable(memberIds: List<kotlin.String>?, deviceIds: Set<String?>) = Unit
            }
            private class Rows {
                fun read(chatId: String) = chatId
            }
            """.trimIndent()

        assertEquals(
            listOf(
                "$REPOSITORY:2:14: use the typed ID for chatId, converting at the transport boundary",
                "$REPOSITORY:2:30: use the typed ID for memberIds, converting at the transport boundary",
                "$REPOSITORY:5:9: use the typed ID for userId, converting at the transport boundary",
                "$REPOSITORY:6:9: use the typed ID for deviceIds, converting at the transport boundary",
                "$REPOSITORY:16:18: use the typed ID for memberIds, converting at the transport boundary",
                "$REPOSITORY:16:51: use the typed ID for deviceIds, converting at the transport boundary",
            ),
            violations(REPOSITORY, source),
        )
        assertEquals(emptyList<String>(), violations(SERVICE, source))
    }

    private fun violations(
        path: String,
        source: String,
    ): List<String> =
        KotlinSourceRules()
            .use {
                it.violations(path, source)
            }

    private companion object {
        const val ROOT = "kotlin/api/src/main/kotlin/com/andrewtinyakov/messenger/chat"
        const val MODEL = "$ROOT/model/Example.kt"
        const val SERVICE = "$ROOT/service/ChatService.kt"
        const val REPOSITORY = "$ROOT/repository/JooqChatRepository.kt"
        const val CONFIG = "$ROOT/config/Settings.kt"
        const val TEST = "kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/chat/ExampleTests.kt"
    }
}
