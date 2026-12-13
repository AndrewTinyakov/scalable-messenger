package com.andrewtinyakov.messenger.infrastructure.database

import com.zaxxer.hikari.HikariDataSource
import org.springframework.beans.factory.ObjectProvider
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.health.autoconfigure.contributor.ConditionalOnEnabledHealthIndicator
import org.springframework.boot.health.contributor.CompositeHealthContributor
import org.springframework.boot.health.contributor.HealthContributor
import org.springframework.boot.jdbc.autoconfigure.DataSourceProperties
import org.springframework.boot.jdbc.health.DataSourceHealthIndicator
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Primary

@Configuration(proxyBeanMethods = false)
class ApiDataSourceConfiguration {
    @Bean
    @ConfigurationProperties("spring.datasource.hikari")
    fun primaryPool(
        properties: DataSourceProperties,
    ): HikariDataSource =
        properties.initializeDataSourceBuilder().type(HikariDataSource::class.java).build()

    @Bean
    @ConfigurationProperties("messenger.database.grpc.hikari")
    fun grpcPool(
        properties: DataSourceProperties,
    ): HikariDataSource =
        properties.initializeDataSourceBuilder().type(HikariDataSource::class.java).build()

    @Bean
    @Primary
    fun dataSource(
        @Qualifier("primaryPool") primary: HikariDataSource,
        @Qualifier("grpcPool") grpc: HikariDataSource,
        @Qualifier("replicaPool") replica: ObjectProvider<HikariDataSource>,
    ) = ApiRoutingDataSource(primary = primary, grpc = grpc, replica = replica.getIfAvailable())

    @Bean
    @ConditionalOnEnabledHealthIndicator("db")
    fun dbHealthContributor(
        @Qualifier("primaryPool") primary: HikariDataSource,
        @Qualifier("replicaPool") replica: ObjectProvider<HikariDataSource>,
    ): HealthContributor {
        val primaryHealth = DataSourceHealthIndicator(primary, primary.connectionTestQuery)
        val standby = replica.getIfAvailable() ?: return primaryHealth
        return CompositeHealthContributor.fromMap(
            mapOf(
                "primaryPool" to primaryHealth,
                "replicaPool" to DataSourceHealthIndicator(standby, standby.connectionTestQuery),
            ),
        )
    }
}
