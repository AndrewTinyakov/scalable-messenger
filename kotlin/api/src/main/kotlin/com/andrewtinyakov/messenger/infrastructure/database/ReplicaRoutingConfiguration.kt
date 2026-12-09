package com.andrewtinyakov.messenger.infrastructure.database

import com.andrewtinyakov.messenger.infrastructure.database.scheduling.ReplicaLagScheduler
import com.zaxxer.hikari.HikariDataSource
import io.micrometer.core.instrument.MeterRegistry
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.boot.autoconfigure.condition.ConditionalOnExpression
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Primary

@Configuration(proxyBeanMethods = false)
@ConditionalOnExpression($$"!'${messenger.database.replica.url:}'.isBlank()")
class ReplicaRoutingConfiguration {
    @Bean
    @ConfigurationProperties("spring.datasource.hikari")
    fun primaryPool(
        properties: DataSourceProperties,
    ): HikariDataSource =
        properties.initializeDataSourceBuilder().type(HikariDataSource::class.java).build()

    @Bean
    @ConfigurationProperties("messenger.database.replica.hikari")
    fun replicaPool(
        properties: DataSourceProperties,
        replica: ReplicaProperties,
    ): HikariDataSource =
        properties.initializeDataSourceBuilder().type(HikariDataSource::class.java).url(requireNotNull(replica.url)).build()
            .apply {
                poolName = "replica"
                isReadOnly = true
            }

    @Bean
    @Primary
    fun dataSource(
        @Qualifier("primaryPool") primary: HikariDataSource,
        @Qualifier("replicaPool") replica: HikariDataSource,
    ) = ReplicaRoutingDataSource(primary, replica)

    @Bean
    fun replicaLagMonitor(
        @Qualifier("primaryPool") primary: HikariDataSource,
        @Qualifier("replicaPool") replica: HikariDataSource,
        properties: ReplicaProperties,
        registry: MeterRegistry,
    ) = ReplicaLagMonitor(primary, replica, properties, registry)

    @Bean
    fun replicaLagScheduler(
        lag: ReplicaLagMonitor,
        properties: ReplicaProperties,
    ) = ReplicaLagScheduler(lag, properties)

    @Bean
    fun replicaRoute(
        routing: ReplicaRoutingDataSource,
        lag: ReplicaLagMonitor,
    ): ReplicaRoute = object : ReplicaRoute {
        override fun servableUntilNanos(): Long? = lag.servableUntilNanos

        override fun <T> on(
            block: () -> T,
        ): T = routing.onReplica(block)
    }
}
