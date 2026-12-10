package com.andrewtinyakov.messenger.infrastructure.messaging.monitoring

import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandAcknowledgementOperation
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandAcknowledgementResult
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandConsumptionOutcome
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandKind
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandProcessingOutcome
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.DependencyCondition
import io.micrometer.core.instrument.Counter
import io.micrometer.core.instrument.Gauge
import io.micrometer.core.instrument.MeterRegistry
import io.micrometer.core.instrument.Timer
import org.springframework.stereotype.Component
import java.time.Duration
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@Component
class CommandMetrics(
    registry: MeterRegistry,
) {
    private val queueDelay = Timer.builder("messenger.command.queue.delay")
        .description("Time from command publication to decoding by the send listener.")
        .register(registry)
    private val consumed = CommandKind.entries.associateWith { kind ->
        CommandConsumptionOutcome.entries.associateWith { outcome ->
            Counter.builder("messenger.command.consumed")
                .description("Command deliveries by processing and acknowledgement outcome.")
                .tags("kind", kind.metricValue, "outcome", outcome.metricValue)
                .register(registry)
        }
    }
    private val processing = CommandKind.entries.associateWith { kind ->
        CommandProcessingOutcome.entries.associateWith { outcome ->
            Timer.builder("messenger.command.processing")
                .description(
                    "Per-delivery decode start through broker acknowledgement attempt, including subsequent batch sequencing waits",
                )
                .tags("kind", kind.metricValue, "outcome", outcome.metricValue)
                .register(registry)
        }
    }
    private val acknowledgements = CommandKind.entries.associateWith { kind ->
        CommandAcknowledgementOperation.entries.associateWith { operation ->
            CommandAcknowledgementResult.entries.associateWith { result ->
                Counter.builder("messenger.command.acknowledgement")
                    .description("Broker acknowledgement and rejection attempts by result.")
                    .tags("kind", kind.metricValue, "operation", operation.metricValue, "result", result.metricValue)
                    .register(registry)
            }
        }
    }
    private val pauses = CommandKind.entries.associateWith { kind ->
        Counter.builder("messenger.command.dependency.pauses")
            .description("Consumer pauses taken instead of rejecting commands while a dependency is unavailable.")
            .tags("kind", kind.metricValue)
            .register(registry)
    }
    private val pausedConsumers = CommandKind.entries.associateWith { kind ->
        AtomicInteger()
            .also { paused ->
                Gauge.builder("messenger.command.dependency.paused.consumers", paused) {
                    it.get().toDouble()
                }
                    .description("Consumers holding deliveries through a dependency outage until processing resumes.")
                    .tags("kind", kind.metricValue)
                    .register(registry)
            }
    }
    private val saturationPauses = CommandKind.entries.associateWith { kind ->
        Counter.builder("messenger.command.dependency.saturation.pauses")
            .description("Short consumer pauses taken instead of rejecting commands while a database pool or bouncer is saturated.")
            .tags("kind", kind.metricValue)
            .register(registry)
    }
    private val saturatedConsumers = CommandKind.entries.associateWith { kind ->
        AtomicInteger()
            .also { paused ->
                Gauge.builder("messenger.command.dependency.saturated.consumers", paused) {
                    it.get().toDouble()
                }
                    .description("Consumers currently paused while a database pool or bouncer is saturated.")
                    .tags("kind", kind.metricValue)
                    .register(registry)
            }
    }
    private val outages = CommandKind.entries.associateWith { kind ->
        Timer.builder("messenger.command.dependency.outage")
            .description("Time a consumer held its deliveries from the first dependency failure until processing resumed.")
            .tags("kind", kind.metricValue)
            .register(registry)
    }

    fun commandDequeued(
        queuedFor: Duration,
    ) = queueDelay.record(queuedFor.coerceAtLeast(Duration.ZERO))

    fun commandProcessingStarted(): Long = System.nanoTime()

    internal fun commandConsumed(
        kind: CommandKind,
        outcome: CommandConsumptionOutcome,
    ) =
        consumed.getValue(kind).getValue(outcome).increment()

    internal fun commandProcessingCompleted(
        kind: CommandKind,
        outcome: CommandProcessingOutcome,
        started: Long,
    ) =
        processing.getValue(kind).getValue(outcome).record(System.nanoTime() - started, TimeUnit.NANOSECONDS)

    internal fun commandAcknowledgementCompleted(
        kind: CommandKind,
        operation: CommandAcknowledgementOperation,
        result: CommandAcknowledgementResult,
    ) = acknowledgements.getValue(kind).getValue(operation).getValue(result).increment()

    internal fun consumptionPaused(
        kind: CommandKind,
        condition: DependencyCondition,
        pause: () -> Unit,
    ) {
        when (condition) {
            DependencyCondition.UNAVAILABLE -> {
                pauses.getValue(kind).increment()
                pause()
            }

            DependencyCondition.SATURATED -> {
                saturationPauses.getValue(kind).increment()
                val paused = saturatedConsumers.getValue(kind)
                paused.incrementAndGet()
                try {
                    pause()
                } finally {
                    paused.decrementAndGet()
                }
            }
        }
    }

    internal fun outageHeld(
        kind: CommandKind,
    ): AutoCloseable {
        val paused = pausedConsumers.getValue(kind)
        paused.incrementAndGet()
        val released = AtomicBoolean()
        return AutoCloseable {
            if (released.compareAndSet(false, true)) {
                paused.decrementAndGet()
            }
        }
    }

    internal fun consumptionResumed(
        kind: CommandKind,
        outage: Duration,
    ) = outages.getValue(kind).record(outage)
}
