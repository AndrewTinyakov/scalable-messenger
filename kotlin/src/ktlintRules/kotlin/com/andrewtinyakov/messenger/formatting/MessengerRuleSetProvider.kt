package com.andrewtinyakov.messenger.formatting

import com.pinterest.ktlint.cli.ruleset.core.api.RuleSetProviderV3
import com.pinterest.ktlint.rule.engine.core.api.Rule
import com.pinterest.ktlint.rule.engine.core.api.RuleProvider
import com.pinterest.ktlint.rule.engine.core.api.RuleSetId

private val ruleSet = RuleSetId("messenger")

internal val messengerAbout = Rule.About(
    maintainer = "Scalable Messenger",
    repositoryUrl = "https://github.com/AndrewTinyakov/scalable-messenger",
)

class MessengerRuleSetProvider : RuleSetProviderV3(ruleSet) {
    override fun getRuleProviders(): Set<RuleProvider> =
        setOf(
            RuleProvider {
                FunctionParameterLayoutRule()
            },
            RuleProvider {
                TrailingLambdaLayoutRule()
            },
            RuleProvider {
                FluentLambdaCallRule()
            },
            RuleProvider {
                NoCatchRule()
            },
        )
}
