package com.andrewtinyakov.messenger.infrastructure.config

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration

@ConfigurationProperties("messenger.protection")
class ProtectionProperties(
    val enabled: Boolean,
    val address: String,
    val token: String,
    val wrappedKeys: String,
    val transportKey: String,
    val timeout: Duration,
    val cacheEntries: Long,
    val cacheTtl: Duration,
) {
    init {
        require(cacheEntries > 0)
        require(cacheTtl.isPositive)
        require(timeout.isPositive)
        if (enabled) {
            require(address.isNotBlank())
            require(token.isNotBlank())
            require(wrappedKeys.isNotBlank())
        } else {
            require(wrappedKeys.isEmpty())
            require(transportKey.isEmpty())
        }
    }
}
