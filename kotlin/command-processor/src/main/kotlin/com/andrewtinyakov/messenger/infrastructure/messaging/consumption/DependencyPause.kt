package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import com.andrewtinyakov.messenger.infrastructure.messaging.monitoring.CommandMetrics
import com.andrewtinyakov.messenger.shared.retry.ExponentialBackoff
import com.rabbitmq.client.Channel
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.event.ContextClosedEvent
import org.springframework.context.event.EventListener
import org.springframework.stereotype.Component
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.TimeUnit

@Component
class DependencyPause internal constructor(
    outage: DependencyOutageProperties,
    saturation: DependencySaturationProperties,
    private val metrics: CommandMetrics,
    random: () -> Double,
    private val stopped: CountDownLatch = CountDownLatch(1),
    private val sleep: (Duration) -> Unit = {
        stopped.await(it.toNanos(), TimeUnit.NANOSECONDS)
    },
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val outageBackoff = ExponentialBackoff(
        initial = outage.initialDelay,
        max = outage.maxDelay,
        spread = outage.jitter,
        random = random,
    )
    private val saturationPause = saturation.pause

    @Autowired
    constructor(
        outage: DependencyOutageProperties,
        saturation: DependencySaturationProperties,
        metrics: CommandMetrics,
    ) : this(
        outage = outage,
        saturation = saturation,
        metrics = metrics,
        random = {
            ThreadLocalRandom.current().nextDouble()
        },
    )

    private val stopping: Boolean
        get() = stopped.count == 0L

    @EventListener(ContextClosedEvent::class)
    fun stop() = stopped.countDown()

    fun runUntilAvailable(
        kind: CommandKind,
        channel: Channel,
        action: () -> Unit,
    ) {
        var outageFailures = 0
        val started = System.nanoTime()
        while (true) {
            val failure = runCatching(action).exceptionOrNull() ?: break
            if (failure !is CommandDependencyFailure || !channel.isOpen || stopping) {
                throw failure
            }
            val delay = when (failure.condition) {
                DependencyCondition.UNAVAILABLE -> {
                    outageBackoff.delayAfter(++outageFailures)
                        .also {
                            logger.warn(
                                "Command consumption paused while a dependency is unavailable: kind={}, attempt={}, delay={}",
                                kind.metricValue,
                                outageFailures,
                                it,
                                failure.cause,
                            )
                        }
                }

                DependencyCondition.SATURATED -> {
                    saturationPause
                        .also {
                            logger.debug(
                                "Command consumption paused while a dependency is saturated: kind={}, delay={}",
                                kind.metricValue,
                                it,
                            )
                        }
                }
            }
            metrics.consumptionPaused(kind, failure.condition) {
                sleep(delay)
            }
            if (stopping) {
                throw failure
            }
        }
        if (outageFailures > 0) {
            val outage = Duration.ofNanos(System.nanoTime() - started)
            metrics.consumptionResumed(kind, outage)
            logger.info("Command consumption resumed: kind={}, pauses={}, outage={}", kind.metricValue, outageFailures, outage)
        }
    }
}
