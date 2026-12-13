package com.andrewtinyakov.messenger.infrastructure.config

import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import tools.jackson.databind.ObjectMapper
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.util.Base64
import java.util.HexFormat

@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(ProtectionProperties::class)
class ProtectionConfiguration {
    @Bean
    fun protection(
        properties: ProtectionProperties,
        mapper: ObjectMapper,
    ): MessageProtection {
        if (!properties.enabled) {
            return MessageProtection.plaintext
        }
        val wrapped = properties.wrappedKeys.split(",")
            .associate { entry ->
                val version = entry.substringBefore("=").toInt()
                val ciphertext = entry.substringAfter("=")
                require(version > 0)
                require((ciphertext.startsWith("vault:") || ciphertext.startsWith("bao:")))
                version to ciphertext
            }
        require(wrapped.size == properties.wrappedKeys.split(",").size)
        val request = HttpRequest.newBuilder(URI.create(properties.address.trimEnd('/') + "/v1/transit/decrypt/messenger"))
            .header("X-Vault-Token", properties.token)
            .header("Content-Type", "application/json")
            .timeout(properties.timeout)
            .POST(
                HttpRequest.BodyPublishers.ofByteArray(
                    mapper.writeValueAsBytes(
                        mapOf(
                            "batch_input" to wrapped.values.map {
                                mapOf("ciphertext" to it)
                            },
                        ),
                    ),
                ),
            ).build()
        val response = HttpClient.newBuilder().connectTimeout(properties.timeout).build()
            .use {
                it.send(request, HttpResponse.BodyHandlers.ofByteArray())
            }
        check(response.statusCode() == 200) {
            "OpenBao could not unwrap messenger keys"
        }
        val results = mapper.readTree(response.body()).path("data").path("batch_results")
        check(results.isArray)
        check(results.size() == wrapped.size)
        val keys = wrapped.keys.mapIndexed { index, version ->
            version to Base64.getDecoder().decode(results[index].path("plaintext").stringValue())
        }.toMap()
        val transport = properties.transportKey.takeIf {
            it.isNotBlank()
        }
            ?.let {
                HexFormat.of().parseHex(it)
            }
        return MessageProtection(keys, transport, properties.cacheEntries, properties.cacheTtl)
    }
}
