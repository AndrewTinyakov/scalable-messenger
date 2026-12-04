package com.andrewtinyakov.messenger.checks

import org.jetbrains.kotlin.K1Deprecation
import org.jetbrains.kotlin.cli.jvm.compiler.EnvironmentConfigFiles
import org.jetbrains.kotlin.cli.jvm.compiler.KotlinCoreEnvironment
import org.jetbrains.kotlin.com.intellij.openapi.util.Disposer
import org.jetbrains.kotlin.com.intellij.openapi.util.text.StringUtil
import org.jetbrains.kotlin.com.intellij.psi.util.PsiTreeUtil
import org.jetbrains.kotlin.config.CompilerConfiguration
import org.jetbrains.kotlin.psi.KtBlockExpression
import org.jetbrains.kotlin.psi.KtIfExpression
import org.jetbrains.kotlin.psi.KtPsiFactory
import java.io.File

fun main(
    args: Array<String>,
) {
    check(args.isNotEmpty()) {
        "No Kotlin sources to scan"
    }
    val violations = KotlinIfBraces()
        .use { checker ->
            args.flatMap { path ->
                checker.violations(path, File(path).readText())
            }
        }
    check(violations.isEmpty()) {
        violations.joinToString("\n", prefix = "Missing Kotlin branch braces:\n")
    }
}

internal class KotlinIfBraces : AutoCloseable {
    private val disposable = Disposer.newDisposable()

    @OptIn(K1Deprecation::class)
    private val environment =
        KotlinCoreEnvironment.createForProduction(disposable, CompilerConfiguration(), EnvironmentConfigFiles.JVM_CONFIG_FILES)
    private val factory = KtPsiFactory(environment.project, markGenerated = false)

    fun violations(
        path: String,
        source: String,
    ): List<String> {
        val text = StringUtil.convertLineSeparators(source)
        val file = factory.createFile(File(path).name, text)
        return buildList {
            for (expression in PsiTreeUtil.findChildrenOfType(file, KtIfExpression::class.java)) {
                if (expression.then !is KtBlockExpression) {
                    add(violation(path, text, expression.ifKeyword.textOffset, "if"))
                }
                val elseKeyword = expression.elseKeyword
                val elseBranch = expression.`else`
                if (elseKeyword != null && elseBranch !is KtIfExpression && elseBranch !is KtBlockExpression) {
                    add(violation(path, text, elseKeyword.textOffset, "else"))
                }
            }
        }
    }

    override fun close() = Disposer.dispose(disposable)

    private fun violation(
        path: String,
        text: String,
        offset: Int,
        keyword: String,
    ): String {
        val line = StringUtil.offsetToLineNumber(text, offset) + 1
        val column = offset - text.lastIndexOf('\n', offset - 1)
        return "$path:$line:$column: add braces to the $keyword branch"
    }
}
