package com.andrewtinyakov.messenger.formatting

import com.pinterest.ktlint.rule.engine.core.api.AutocorrectDecision
import com.pinterest.ktlint.rule.engine.core.api.ElementType.VALUE_PARAMETER_LIST
import com.pinterest.ktlint.rule.engine.core.api.IndentConfig
import com.pinterest.ktlint.rule.engine.core.api.Rule
import com.pinterest.ktlint.rule.engine.core.api.RuleAutocorrectApproveHandler
import com.pinterest.ktlint.rule.engine.core.api.RuleId
import com.pinterest.ktlint.rule.engine.core.api.children20
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.EditorConfig
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.INDENT_SIZE_PROPERTY
import com.pinterest.ktlint.rule.engine.core.api.editorconfig.INDENT_STYLE_PROPERTY
import com.pinterest.ktlint.rule.engine.core.api.ifAutocorrectAllowed
import com.pinterest.ktlint.rule.engine.core.api.isWhiteSpaceWithNewline20
import com.pinterest.ktlint.rule.engine.core.api.prevLeaf
import com.pinterest.ktlint.rule.engine.core.api.upsertWhitespaceBeforeMe
import com.pinterest.ktlint.ruleset.standard.rules.ParameterListWrappingRule
import org.jetbrains.kotlin.com.intellij.lang.ASTNode
import org.jetbrains.kotlin.psi.KtNamedFunction
import org.jetbrains.kotlin.psi.KtParameterList

internal class FunctionParameterLayoutRule :
    Rule(
        ruleId = RuleId("messenger:function-parameter-layout"),
        about = messengerAbout,
        usesEditorConfigProperties = ParameterListWrappingRule().usesEditorConfigProperties,
    ),
    RuleAutocorrectApproveHandler {
    private val standardWrapping = ParameterListWrappingRule()
    private var indent = IndentConfig.DEFAULT_INDENT_CONFIG

    override fun beforeFirstNode(
        editorConfig: EditorConfig,
    ) {
        standardWrapping.beforeFirstNode(editorConfig)
        indent = IndentConfig(editorConfig[INDENT_STYLE_PROPERTY], editorConfig[INDENT_SIZE_PROPERTY])
        if (indent.disabled) {
            stopTraversalOfAST()
        }
    }

    override fun beforeVisitChildNodes(
        node: ASTNode,
        emit: (Int, String, Boolean) -> AutocorrectDecision,
    ) {
        if (node.elementType != VALUE_PARAMETER_LIST || (node.treeParent?.psi as? KtNamedFunction)?.name == null) {
            standardWrapping.beforeVisitChildNodes(node, emit)
            return
        }
        val parameters = node.psi as KtParameterList
        val firstParameter = parameters.parameters.firstOrNull() ?: return
        val alreadyWrapped = node.children20.any {
            it.isWhiteSpaceWithNewline20
        }
        val toWrap = if (alreadyWrapped) {
            listOf(firstParameter)
        } else {
            parameters.parameters
        }
        toWrap.forEach { parameter ->
            wrapBefore(parameter.node, indent.childIndentOf(node), "Start the function parameter on a new line", emit)
        }
        parameters.rightParenthesis?.node?.let { closing ->
            wrapBefore(closing, indent.parentIndentOf(node), "Put the closing parenthesis on its own line", emit)
        }
    }

    private fun wrapBefore(
        node: ASTNode,
        whitespace: String,
        message: String,
        emit: (Int, String, Boolean) -> AutocorrectDecision,
    ) {
        if (!node.prevLeaf.isWhiteSpaceWithNewline20) {
            emit(node.startOffset, message, true)
                .ifAutocorrectAllowed {
                    node.upsertWhitespaceBeforeMe(whitespace)
                }
        }
    }
}
