package com.andrewtinyakov.messenger.formatting

import com.pinterest.ktlint.rule.engine.core.api.AutocorrectDecision
import com.pinterest.ktlint.rule.engine.core.api.ElementType.DOT_QUALIFIED_EXPRESSION
import com.pinterest.ktlint.rule.engine.core.api.ElementType.SAFE_ACCESS_EXPRESSION
import com.pinterest.ktlint.rule.engine.core.api.IndentConfig
import com.pinterest.ktlint.rule.engine.core.api.Rule
import com.pinterest.ktlint.rule.engine.core.api.RuleAutocorrectApproveHandler
import com.pinterest.ktlint.rule.engine.core.api.RuleId
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.EditorConfig
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.INDENT_SIZE_PROPERTY
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.INDENT_STYLE_PROPERTY
import com.pinterest.ktlint.rule.engine.core.api.ifAutocorrectAllowed
import com.pinterest.ktlint.rule.engine.core.api.isWhiteSpaceWithNewline20
import com.pinterest.ktlint.rule.engine.core.api.prevLeaf
import com.pinterest.ktlint.rule.engine.core.api.upsertWhitespaceBeforeMe
import org.jetbrains.kotlin.com.intellij.lang.ASTNode
import org.jetbrains.kotlin.psi.KtCallExpression
import org.jetbrains.kotlin.psi.KtQualifiedExpression

internal class FluentLambdaCallRule :
    Rule(
        ruleId = RuleId("messenger:fluent-lambda-call"),
        about = messengerAbout,
        usesEditorConfigProperties = setOf(INDENT_SIZE_PROPERTY, INDENT_STYLE_PROPERTY),
    ),
    RuleAutocorrectApproveHandler {
    private var indent = IndentConfig.DEFAULT_INDENT_CONFIG

    override fun beforeFirstNode(
        editorConfig: EditorConfig,
    ) {
        indent = IndentConfig(editorConfig[INDENT_STYLE_PROPERTY], editorConfig[INDENT_SIZE_PROPERTY])
        if (indent.disabled) {
            stopTraversalOfAST()
        }
    }

    override fun beforeVisitChildNodes(
        node: ASTNode,
        emit: (Int, String, Boolean) -> AutocorrectDecision,
    ) {
        if (node.elementType != DOT_QUALIFIED_EXPRESSION && node.elementType != SAFE_ACCESS_EXPRESSION) {
            return
        }
        val qualified = node.psi as KtQualifiedExpression
        val selector = qualified.selectorExpression as? KtCallExpression ?: return
        if (selector.lambdaArguments.isEmpty()) {
            return
        }
        val receiver = qualified.receiverExpression
        val receiverCall = (receiver as? KtQualifiedExpression)?.selectorExpression ?: receiver
        if (receiverCall !is KtCallExpression) {
            return
        }
        val operator = qualified.operationTokenNode
        if (!operator.prevLeaf.isWhiteSpaceWithNewline20) {
            emit(operator.startOffset, "Start the chained call with a trailing lambda on a new line", true)
                .ifAutocorrectAllowed {
                    operator.upsertWhitespaceBeforeMe(indent.childIndentOf(node))
                }
        }
    }
}
