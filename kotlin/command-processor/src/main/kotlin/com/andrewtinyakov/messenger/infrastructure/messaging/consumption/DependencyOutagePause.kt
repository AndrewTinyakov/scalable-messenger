package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import com.andrewtinyakov.messenger.infrastructure.messaging.monitoring.CommandMetrics
import com.rabbitmq.client.Channel
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.stereotype.Component
import java.time.Duration
import java.util.concurrent.ThreadLocalRandom

@Component
class DependencyOutagePause internal constructor(
    private val properties: DependencyOutageProperties,
    private val metrics: CommandMetrics,
    private val sample: () -> Double,
    private val sleep: (Duration) -> Unit,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    @Autowired
    constructor(
        properties: DependencyOutageProperties,
        metrics: CommandMetrics,
    ) : this(
        properties = properties,
        metrics = metrics,
        sample = {
            ThreadLocalRandom.current().nextDouble()
        },
        sleep = {
            Thread.sleep(it)
        },
    )

    fun runUntilAvailable(
        kind: CommandKind,
        channel: Channel,
        action: () -> Unit,
    ) {
        var attempt = 0
        val started = System.nanoTime()
        while (true) {
            val failure = runCatching(action).exceptionOrNull() ?: break
            if (failure !is DependencyUnavailableException || !channel.isOpen) {
                throw failure
            }
            val delay = properties.delay(attempt, sample())
            attempt++
            logger.warn(
                "Command consumption paused while a dependency is unavailable: kind={}, attempt={}, delay={}",
                kind.metricValue,
                attempt,
                delay,
                failure.cause,
            )
            metrics.consumptionPaused(kind) {
                sleep(delay)
            }
        }
        if (attempt > 0) {
            val outage = Duration.ofNanos(System.nanoTime() - started)
            metrics.consumptionResumed(kind, outage)
            logger.info("Command consumption resumed: kind={}, pauses={}, outage={}", kind.metricValue, attempt, outage)
        }
    }
}
