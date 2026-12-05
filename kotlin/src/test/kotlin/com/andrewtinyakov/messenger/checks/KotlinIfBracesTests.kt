package com.andrewtinyakov.messenger.checks

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class KotlinIfBracesTests {
    @Test
    fun `reports one-line guards and multiline branches`() {
        val source =
            """
            fun choose(first: Boolean, second: Boolean): Int {
                if (first) return 1
                if (second)
                    return 2
                return 3
            }
            """.trimIndent()

        assertEquals(
            listOf(
                "Example.kt:2:5: add braces to the if branch",
                "Example.kt:3:5: add braces to the if branch",
            ),
            violations("Example.kt", source),
        )
    }

    @Test
    fun `reports qualified and binary else branches in scripts`() {
        val source =
            """
            val name = if (ready) { "ready" } else project.name
            val count = if (ready) { 1 } else 1 + 2
            if (ready) println(name)
            """.trimIndent()

        assertEquals(
            listOf(
                "build.gradle.kts:1:35: add braces to the else branch",
                "build.gradle.kts:2:30: add braces to the else branch",
                "build.gradle.kts:3:1: add braces to the if branch",
            ),
            violations("build.gradle.kts", source),
        )
    }

    @Test
    fun `requires braces on the if branch within a chain`() {
        val source = "val count = if (first) { 1 } else if (second) 2 else { 3 }"

        assertEquals(
            listOf("Example.kt:1:35: add braces to the if branch"),
            violations("Example.kt", source),
        )
    }

    @Test
    fun `accepts a braced chain and ignores Kotlin syntax in string literals`() {
        val source =
            """
            val text = "if (first) 1 else 2"
            val count = if (first) {
                1
            } else if (second) {
                2
            } else {
                3
            }
            """.trimIndent()

        assertEquals(emptyList<String>(), violations("Example.kt", source))
    }

    private fun violations(
        path: String,
        source: String,
    ): List<String> =
        KotlinIfBraces()
            .use {
                it.violations(path, source)
            }
}
