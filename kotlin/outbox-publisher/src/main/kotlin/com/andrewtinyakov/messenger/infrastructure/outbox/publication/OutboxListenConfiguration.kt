package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.postgresql.PGProperty
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.sql.DriverManager
import java.util.Properties
import javax.sql.DataSource

@Configuration(proxyBeanMethods = false)
class OutboxListenConfiguration {
    @Bean
    fun outboxListenConnections(
        dataSource: DataSource,
        properties: OutboxPublisherProperties,
        @Value("\${spring.datasource.username:}") username: String,
        @Value("\${spring.datasource.password:}") password: String,
    ): OutboxListenConnections {
        val url = properties.listenUrl ?: return OutboxListenConnections { dataSource.connection }
        val timeoutSeconds = properties.listenTimeout.toSeconds().toString()
        val connectionProperties = Properties().apply {
            setProperty(PGProperty.USER.getName(), username)
            setProperty(PGProperty.PASSWORD.getName(), password)
            setProperty(PGProperty.CONNECT_TIMEOUT.getName(), timeoutSeconds)
            setProperty(PGProperty.LOGIN_TIMEOUT.getName(), timeoutSeconds)
            setProperty(PGProperty.SOCKET_TIMEOUT.getName(), timeoutSeconds)
        }
        return OutboxListenConnections { DriverManager.getConnection(url, connectionProperties) }
    }
}
