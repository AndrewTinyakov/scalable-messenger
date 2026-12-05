package com.andrewtinyakov.messenger.checks

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.objectweb.asm.ClassReader
import java.io.File

class JooqRepositoryMappingScannerTests {
    @Test
    fun `rejects indexed column reads and construction from record values outside private toModel`() {
        val classes = System.getProperty("plainSqlFixture.classes").split(File.pathSeparator).map(::File)
            .flatMap { directory ->
                directory.walkTopDown()
                    .filter {
                        it.extension == "class"
                    }
                    .map {
                        it.inputStream().use(::ClassReader)
                    }
                    .toList()
            }
        val scanner = JooqRepositoryMappingScanner(JooqPlainSqlApi(File(System.getProperty("plainSqlFixture.jooq"))), classes)
        val violations = scanner.scan(classes)
        assertTrue(
            violations.all {
                it.sourceFile == "RepositoryMappingFixture.kt" && it.line > 0
            },
        )
        assertEquals(
            listOf(
                "component1",
                "get",
                "getValue",
                "getValue",
                "fetchOne",
                "indexed record array read",
                "indexed record list read",
                "mapping",
                "value1",
                "value1",
            ).sorted(),
            violations.mapNotNull {
                it.message.substringAfter("Found ", "").removeSuffix(".").removePrefix("an ")
                    .ifEmpty {
                        null
                    }
            }.sorted(),
        )
        assertEquals(
            listOf("map", "mappedCopy", "mappedLocal", "toModel", "toWrongName").sorted(),
            violations.filter {
                "builds RepositoryProbe" in it.message
            }
                .map {
                    it.message.substringBefore(" builds")
                }
                .sorted(),
        )
    }
}
