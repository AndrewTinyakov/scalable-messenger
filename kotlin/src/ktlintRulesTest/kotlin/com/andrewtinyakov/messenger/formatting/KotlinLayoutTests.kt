package com.andrewtinyakov.messenger.formatting

import com.pinterest.ktlint.cli.ruleset.core.api.RuleSetProviderV3
import com.pinterest.ktlint.rule.engine.api.Code
import com.pinterest.ktlint.rule.engine.api.KtLintRuleEngine
import com.pinterest.ktlint.rule.engine.api.LintError
import com.pinterest.ktlint.rule.engine.core.api.AutocorrectDecision.ALLOW_AUTOCORRECT
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.nio.file.Path
import java.util.ServiceLoader

class KotlinLayoutTests {
    private val engine = KtLintRuleEngine(
        ServiceLoader.load(RuleSetProviderV3::class.java)
            .flatMap {
                it.getRuleProviders()
            }.toSet(),
    )
    private val path = Path.of("src/ktlintRulesTest/kotlin/LayoutFixture.kt").toAbsolutePath()

    @Test
    fun `rejects every catch clause without offering an automatic rewrite`() {
        val source =
            """
            fun read(): String = try {
                load()
            } catch (_: IOException) {
                "offline"
            } catch (_: Exception) {
                "unavailable"
            } finally {
                close()
            }
            """.trimIndent() + "\n"
        val violations = lint(source)
            .filter {
                it.ruleId.value == "messenger:no-catch"
            }
        assertEquals(
            listOf(3, 5),
            violations.map {
                it.line
            },
        )
        assertTrue(
            violations.all {
                !it.canBeAutoCorrected
            },
        )
    }

    @Test
    fun `allows runCatching and cleanup in finally`() {
        val source =
            """
            fun read(): Result<String> = try {
                runCatching {
                    "catch (_: Exception)"
                }
            } finally {
                close()
            }
            """.trimIndent() + "\n"
        assertEquals(emptyList<LintError>(), lint(source))
    }

    @Test
    fun `repairs signature boundaries without breaking existing parameter groups`() {
        assertLayout(
            before = """
                fun state(chatId: ChatId, userId: UserId,
                    minSeq: Long?, minMemberSeq: Long? = null): State =
                    repository.find(chatId, userId)?.takeIf { it.lastSeq >= minSeq }
            """,
            after = """
                fun state(
                    chatId: ChatId, userId: UserId,
                    minSeq: Long?, minMemberSeq: Long? = null,
                ): State =
                    repository.find(chatId, userId)
                        ?.takeIf {
                            it.lastSeq >= minSeq
                        }
            """,
            "messenger:function-parameter-layout",
            "messenger:fluent-lambda-call",
            "messenger:trailing-lambda-layout",
        )
    }

    @Test
    fun `wraps inline declarations and braced branches and keeps else if together`() {
        assertLayout(
            before = """
                fun choose(id: Int, limit: Int): Int { return if (id > limit) { id } else if (limit > 0) { limit } else { 0 } }
            """,
            after = """
                fun choose(
                    id: Int,
                    limit: Int,
                ): Int {
                    return if (id > limit) {
                        id
                    } else if (limit > 0) {
                        limit
                    } else {
                        0
                    }
                }
            """,
            "messenger:function-parameter-layout",
            "standard:statement-wrapping",
        )
    }

    @Test
    fun `wraps a trailing lambda after its arrow and preserves a short suffix after wrapped arguments`() {
        assertLayout(
            before = """
                val events = repository.fetch().map { event ->
                    OutboxEvent(
                        id = event.id,
                        payload = event.payload,
                    ).toOutboxMessage(mapper)
                }.filter select@{ message -> message.payload.isNotEmpty() }
            """,
            after = """
                val events = repository.fetch()
                    .map { event ->
                        OutboxEvent(
                            id = event.id,
                            payload = event.payload,
                        ).toOutboxMessage(mapper)
                    }
                    .filter select@{ message ->
                        message.payload.isNotEmpty()
                    }
            """,
            "messenger:fluent-lambda-call",
            "messenger:trailing-lambda-layout",
        )
    }

    @Test
    fun `preserves a short call already split after wrapped arguments`() {
        val source =
            """
            val event = OutboxEvent(
                id = id,
                payload = payload,
            )
                .toOutboxMessage(mapper)
            """.trimIndent() + "\n"
        assertEquals(emptyList<LintError>(), lint(source))
        assertEquals(source, format(source))
    }

    private fun assertLayout(
        before: String,
        after: String,
        vararg rules: String,
    ) {
        val source = before.trimIndent() + "\n"
        val expected = after.trimIndent() + "\n"
        val violations = lint(source)
            .map {
                it.ruleId.value
            }.toSet()
        assertTrue(violations.containsAll(rules.toList()), violations.toString())
        val formatted = format(source)
        assertEquals(expected, formatted)
        assertEquals(emptyList<LintError>(), lint(formatted))
        assertEquals(formatted, format(formatted))
    }

    private fun lint(
        source: String,
    ): List<LintError> = buildList {
        engine.lint(Code.fromSnippetWithPath(source, path), ::add)
    }

    private fun format(
        source: String,
    ): String =
        engine.format(Code.fromSnippetWithPath(source, path)) {
            ALLOW_AUTOCORRECT
        }
}
