package com.andrewtinyakov.messenger.checks

import org.objectweb.asm.ClassReader
import java.io.File

fun main(
    args: Array<String>,
) {
    val repository = File(args[1])
    val classes = args.drop(2).map(::File)
        .flatMap { directory ->
            directory.walkTopDown()
                .filter {
                    it.extension == "class"
                }
                .map { file ->
                    file.inputStream().use(::ClassReader) to directory
                }
                .toList()
        }
    check(classes.isNotEmpty()) {
        "No production classes to check for jOOQ repository mappings"
    }
    val readers = classes.map {
        it.first
    }
    val directories = classes.groupBy({ it.first.className }, { it.second })
    val findings = JooqRepositoryMappingScanner(JooqPlainSqlApi(File(args[0])), readers).scan(readers)
        .map { finding ->
            val path = sourcePath(repository, directories.getValue(finding.owner), finding.owner, finding.sourceFile)
            "$path:${finding.line}: ${finding.message}"
        }.distinct().sorted()
    check(findings.isEmpty()) {
        findings.joinToString("\n", prefix = "Invalid jOOQ repository mappings:\n")
    }
}
