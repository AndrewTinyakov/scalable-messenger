package com.andrewtinyakov.messenger.checks

import org.jetbrains.kotlin.K1Deprecation
import org.jetbrains.kotlin.cli.jvm.compiler.EnvironmentConfigFiles
import org.jetbrains.kotlin.cli.jvm.compiler.KotlinCoreEnvironment
import org.jetbrains.kotlin.com.intellij.openapi.util.Disposer
import org.jetbrains.kotlin.com.intellij.openapi.util.text.StringUtil
import org.jetbrains.kotlin.com.intellij.psi.PsiElement
import org.jetbrains.kotlin.com.intellij.psi.util.PsiTreeUtil
import org.jetbrains.kotlin.config.CompilerConfiguration
import org.jetbrains.kotlin.lexer.KtTokens
import org.jetbrains.kotlin.psi.KtAnnotationEntry
import org.jetbrains.kotlin.psi.KtBinaryExpression
import org.jetbrains.kotlin.psi.KtCallExpression
import org.jetbrains.kotlin.psi.KtClassOrObject
import org.jetbrains.kotlin.psi.KtEscapeStringTemplateEntry
import org.jetbrains.kotlin.psi.KtNamedFunction
import org.jetbrains.kotlin.psi.KtObjectDeclaration
import org.jetbrains.kotlin.psi.KtParameter
import org.jetbrains.kotlin.psi.KtPsiFactory
import org.jetbrains.kotlin.psi.KtPsiUtil
import java.io.File

fun main(
    args: Array<String>,
) {
    check(args.isNotEmpty()) {
        "No Kotlin sources to scan"
    }
    val violations = KotlinSourceRules()
        .use { checker ->
            args.flatMap { path ->
                checker.violations(path, File(path).readText())
            }
        }
    check(violations.isEmpty()) {
        violations.joinToString("\n", prefix = "Kotlin source rule violations:\n")
    }
}

internal class KotlinSourceRules : AutoCloseable {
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
        val production = path.contains("/src/main/")
        val repositoryLayer = production && path.contains("/repository/")
        return buildList {
            for (call in PsiTreeUtil.findChildrenOfType(file, KtCallExpression::class.java)) {
                if (call.isCombinedPrecondition()) {
                    add(violation(path, text, call, "split ${call.calleeExpression?.text} into one call per condition"))
                }
            }
            for (escape in PsiTreeUtil.findChildrenOfType(file, KtEscapeStringTemplateEntry::class.java)) {
                if (escape.unescapedValue == "$" && escape.nextSibling?.text?.startsWith("{") == true) {
                    add(violation(path, text, escape, "write the placeholder in a multi-dollar string"))
                }
            }
            if (production) {
                for (annotation in PsiTreeUtil.findChildrenOfType(file, KtAnnotationEntry::class.java)) {
                    if (annotation.bindsApplicationSetting()) {
                        add(violation(path, text, annotation, "bind application settings through a @ConfigurationProperties class"))
                    }
                }
            }
            if (repositoryLayer) {
                for (parameter in PsiTreeUtil.findChildrenOfType(file, KtParameter::class.java)) {
                    if (parameter.isRawIdentifier()) {
                        val message = "use the typed ID for ${parameter.name}, converting at the transport boundary"
                        add(violation(path, text, parameter, message))
                    }
                }
            }
        }
    }

    override fun close() = Disposer.dispose(disposable)

    private fun KtCallExpression.isCombinedPrecondition(): Boolean {
        if (calleeExpression?.text !in PRECONDITIONS) {
            return false
        }
        val condition = valueArguments.firstOrNull()?.getArgumentExpression()
        val expression = KtPsiUtil.safeDeparenthesize(condition ?: return false)
        return expression is KtBinaryExpression && expression.operationToken == KtTokens.ANDAND
    }

    private fun KtAnnotationEntry.bindsApplicationSetting(): Boolean {
        if (shortName?.asString() != "Value") {
            return false
        }
        val keys = PLACEHOLDER.findAll(valueArguments.firstOrNull()?.getArgumentExpression()?.text.orEmpty())
            .map {
                it.groupValues[1]
            }.toList()
        return keys.isEmpty() || keys.any { key ->
            FRAMEWORK_KEY_PREFIXES.none(key::startsWith)
        }
    }

    private fun KtParameter.isRawIdentifier(): Boolean {
        val parameterName = name ?: return false
        val type = typeReference?.text?.replace(WHITESPACE, "")?.replace(KOTLIN_PACKAGE, "")?.replace("?", "") ?: return false
        val owner = ownerFunction as? KtNamedFunction ?: return false
        return owner.isExposed() && IDENTIFIER_NAME.matches(parameterName) && type in RAW_IDENTIFIER_TYPES
    }

    private fun KtNamedFunction.isExposed(): Boolean {
        val enclosing = generateSequence(PsiTreeUtil.getParentOfType(this, KtClassOrObject::class.java)) {
            PsiTreeUtil.getParentOfType(it, KtClassOrObject::class.java)
        }
        return !isLocal && !hasModifier(KtTokens.PRIVATE_KEYWORD) && enclosing.none {
            it.isLocal || it.hasModifier(KtTokens.PRIVATE_KEYWORD) || (it is KtObjectDeclaration && it.isObjectLiteral())
        }
    }

    private fun violation(
        path: String,
        text: String,
        element: PsiElement,
        message: String,
    ): String {
        val offset = element.textOffset
        val line = StringUtil.offsetToLineNumber(text, offset) + 1
        val column = offset - text.lastIndexOf('\n', offset - 1)
        return "$path:$line:$column: $message"
    }

    private companion object {
        val PRECONDITIONS = setOf("require", "check")
        val FRAMEWORK_KEY_PREFIXES = listOf("spring.", "local.")
        val PLACEHOLDER = Regex("""\$\{([^}:]+)""")
        val IDENTIFIER_NAME = Regex("""(id|ids|[a-z][A-Za-z]*Ids?)""")
        val WHITESPACE = Regex("""\s+""")
        val KOTLIN_PACKAGE = Regex("""kotlin\.(collections\.)?""")
        val RAW_IDENTIFIER_TYPES = setOf("String", "List<String>", "Set<String>", "Collection<String>")
    }
}
