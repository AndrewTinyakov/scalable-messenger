package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.postgresql.ds.PGSimpleDataSource
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration

@Configuration(proxyBeanMethods = false)
class OutboxListenConfiguration {
    @Bean
    fun outboxListenConnections(properties: OutboxPublisherProperties, dataSource: DataSourceProperties): OutboxListenConnections {
        val timeoutSeconds = properties.listenTimeout.toSeconds().toInt()
        val listenDataSource = PGSimpleDataSource().apply {
            setURL(properties.listenUrl ?: dataSource.determineUrl())
            if (user.isNullOrEmpty()) user = dataSource.determineUsername()
            if (password.isNullOrEmpty()) password = dataSource.determinePassword()
            connectTimeout = timeoutSeconds
            loginTimeout = timeoutSeconds
            socketTimeout = timeoutSeconds
        }
        return OutboxListenConnections { listenDataSource.connection }
    }
}
