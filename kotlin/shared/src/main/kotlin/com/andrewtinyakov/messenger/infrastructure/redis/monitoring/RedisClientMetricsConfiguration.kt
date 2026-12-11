package com.andrewtinyakov.messenger.infrastructure.redis.monitoring

import io.lettuce.core.metrics.MicrometerCommandLatencyRecorder
import io.lettuce.core.metrics.MicrometerOptions
import io.micrometer.core.instrument.MeterRegistry
import io.micrometer.core.instrument.config.MeterFilter
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass
import org.springframework.boot.data.redis.autoconfigure.ClientResourcesBuilderCustomizer
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration

@Configuration(proxyBeanMethods = false)
@ConditionalOnClass(
    name = [
        "io.lettuce.core.metrics.MicrometerCommandLatencyRecorder",
        "org.springframework.boot.data.redis.autoconfigure.ClientResourcesBuilderCustomizer",
    ],
)
class RedisClientMetricsConfiguration {
    @Bean
    fun redisCommandLatencyRecorder(
        registry: MeterRegistry,
    ): ClientResourcesBuilderCustomizer {
        val options = MicrometerOptions.builder()
            .histogram(false)
            .targetPercentiles(DoubleArray(0))
            .localDistinction(false)
            .build()
        return ClientResourcesBuilderCustomizer { resources ->
            resources.commandLatencyRecorder(MicrometerCommandLatencyRecorder(registry, options))
        }
    }

    @Bean
    fun redisClientMeterFilter(): MeterFilter = RedisClientMeterFilter
}
