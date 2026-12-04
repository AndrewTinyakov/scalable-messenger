package com.andrewtinyakov.messenger.formatting

import com.pinterest.ktlint.rule.engine.core.api.AutocorrectDecision
import com.pinterest.ktlint.rule.engine.core.api.ElementType.EOL_COMMENT
import com.pinterest.ktlint.rule.engine.core.api.ElementType.LAMBDA_ARGUMENT
import com.pinterest.ktlint.rule.engine.core.api.IndentConfig
import com.pinterest.ktlint.rule.engine.core.api.Rule
import com.pinterest.ktlint.rule.engine.core.api.RuleAutocorrectApproveHandler
import com.pinterest.ktlint.rule.engine.core.api.RuleId
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.EditorConfig
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.INDENT_SIZE_PROPERTY
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.INDENT_STYLE_PROPERTY
import com.pinterest.ktlint.rule.engine.core.api.firstChildLeafOrSelf20
import com.pinterest.ktlint.rule.engine.core.api.hasNewLineInClosedRange
import com.pinterest.ktlint.rule.engine.core.api.ifAutocorrectAllowed
import com.pinterest.ktlint.rule.engine.core.api.indent20
import com.pinterest.ktlint.rule.engine.core.api.isWhiteSpaceWithNewline20
import com.pinterest.ktlint.rule.engine.core.api.prevLeaf
import com.pinterest.ktlint.rule.engine.core.api.upsertWhitespaceAfterMe
import com.pinterest.ktlint.rule.engine.core.api.upsertWhitespaceBeforeMe
import org.jetbrains.kotlin.com.intellij.lang.ASTNode
import org.jetbrains.kotlin.psi.KtLambdaArgument

internal class TrailingLambdaLayoutRule :
    Rule(
        ruleId = RuleId("messenger:trailing-lambda-layout"),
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
        if (node.elementType != LAMBDA_ARGUMENT) {
            return
        }
        val lambda = (node.psi as KtLambdaArgument).getLambdaExpression()?.functionLiteral ?: return
        val opening = lambda.lBrace.node
        val closing = lambda.rBrace?.node ?: return
        val argumentStart = node.firstChildLeafOrSelf20
        val beforeOpening = argumentStart.prevLeaf
        if (beforeOpening.isWhiteSpaceWithNewline20 && beforeOpening?.prevLeaf?.elementType != EOL_COMMENT) {
            emit(argumentStart.startOffset, "Keep the trailing lambda brace on the call line", true)
                .ifAutocorrectAllowed {
                    argumentStart.upsertWhitespaceBeforeMe(" ")
                }
        }
        val firstStatement = lambda.bodyExpression?.statements?.firstOrNull() ?: return
        val header = lambda.arrow?.node ?: opening
        if (!hasNewLineInClosedRange(header, firstStatement.node.firstChildLeafOrSelf20)) {
            emit(header.startOffset, "Start the trailing lambda body on a new line", true)
                .ifAutocorrectAllowed {
                    header.upsertWhitespaceAfterMe(indent.childIndentOf(opening))
                }
        }
        if (!closing.prevLeaf.isWhiteSpaceWithNewline20) {
            emit(closing.startOffset, "Put the trailing lambda closing brace on its own line", true)
                .ifAutocorrectAllowed {
                    closing.upsertWhitespaceBeforeMe(opening.indent20)
                }
        }
    }
}
