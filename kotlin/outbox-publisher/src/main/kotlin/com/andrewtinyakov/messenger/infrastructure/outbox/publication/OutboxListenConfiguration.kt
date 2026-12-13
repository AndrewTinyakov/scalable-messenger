package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.postgresql.Driver
import org.postgresql.PGProperty
import org.postgresql.ds.PGSimpleDataSource
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.util.Properties

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty("messenger.buckets.enabled", havingValue = "false", matchIfMissing = true)
class OutboxListenConfiguration {
    @Bean
    fun outboxListenConnections(
        properties: OutboxPublisherProperties,
        dataSource: DataSourceProperties,
    ): OutboxListenConnections {
        val credentials = Properties()
            .apply {
                PGProperty.USER.set(this, dataSource.determineUsername())
                PGProperty.PASSWORD.set(this, dataSource.determinePassword())
            }
        val url = properties.listenUrl ?: dataSource.determineUrl()
        val connectionProperties = requireNotNull(Driver.parseURL(url, credentials)) {
            "Invalid PostgreSQL URL for the outbox listener"
        }
        val timeoutSeconds = properties.listenTimeout.toSeconds().toInt()
        val listenDataSource = PGSimpleDataSource()
            .apply {
                PGProperty.values()
                    .forEach { property ->
                        setProperty(property, property.getOrDefault(connectionProperties))
                    }
                connectTimeout = timeoutSeconds
                loginTimeout = timeoutSeconds
                socketTimeout = timeoutSeconds
            }
        return OutboxListenConnections {
            listenDataSource.connection
        }
    }
}
