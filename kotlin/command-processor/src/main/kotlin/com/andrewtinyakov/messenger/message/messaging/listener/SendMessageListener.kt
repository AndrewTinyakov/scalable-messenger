package com.andrewtinyakov.messenger.message.messaging.listener

import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageBatchCommandV1
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandConsumptionOutcome
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandDependencyFailure
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandKind
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.DependencyPause
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.consumeMessage
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.dependencyCondition
import com.andrewtinyakov.messenger.infrastructure.messaging.monitoring.CommandMetrics
import com.andrewtinyakov.messenger.infrastructure.messaging.rabbit.CommandTopology
import com.andrewtinyakov.messenger.infrastructure.messaging.rabbit.DeadLetterReason
import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStage
import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStageEvent
import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStageRecorder
import com.andrewtinyakov.messenger.message.model.PendingDelivery
import com.andrewtinyakov.messenger.message.model.PendingSend
import com.andrewtinyakov.messenger.message.model.SendBatch
import com.andrewtinyakov.messenger.message.model.SendTarget
import com.andrewtinyakov.messenger.message.model.toCommands
import com.andrewtinyakov.messenger.message.model.toSendRequest
import com.andrewtinyakov.messenger.message.service.MessageSendBatchService
import com.andrewtinyakov.messenger.message.service.MessageSendService
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.rabbitmq.client.Channel
import org.slf4j.LoggerFactory
import org.springframework.amqp.core.Message
import org.springframework.amqp.rabbit.annotation.RabbitListener
import org.springframework.stereotype.Component
import tools.jackson.databind.ObjectMapper
import java.time.Duration
import java.time.OffsetDateTime
import javax.crypto.AEADBadTagException

@Component
class SendMessageListener(
    private val messageSendService: MessageSendService,
    private val sendBatchService: MessageSendBatchService,
    private val metrics: CommandMetrics,
    private val dependencyPause: DependencyPause,
    mapper: ObjectMapper,
    private val protection: MessageProtection,
) {
    init {
        protection.requireTransport()
    }

    private val reader = mapper.readerFor(SendMessageCommandV1::class.java)
    private val envelopeReader = mapper.readerFor(SendMessageBatchCommandV1::class.java)
    private val logger = LoggerFactory.getLogger(javaClass)

    @RabbitListener(
        queues = ["#{@sendQueueNames}"],
        containerFactory = "sendBatchListenerContainerFactory",
    )
    fun onSendCommand(
        messages: List<Message>,
        channel: Channel,
    ) {
        val received = SendStageRecorder.beginEach(SendStage.LISTENER_RECEIVED, messages) {
            it.messageProperties.deliveryTag
        }
        val deliveries = decodeDeliveries(messages, received, channel)
        val settled = mutableSetOf<Long>()
        dependencyPause.runUntilAvailable(
            kind = CommandKind.SEND,
            channel = channel,
            progress = {
                settled.size
            },
        ) {
            processDeliveries(
                deliveries.filterNot {
                    it.deliveryTag in settled
                },
                channel,
                settled,
            )
        }
    }

    private fun processDeliveries(
        deliveries: List<PendingDelivery>,
        channel: Channel,
        settled: MutableSet<Long>,
    ) {
        val singles = mutableListOf<PendingSend>()
        deliveries.forEach { delivery ->
            when (delivery) {
                is PendingDelivery.Single -> {
                    singles += delivery.send
                }

                is PendingDelivery.Envelope -> {
                    processSingles(singles.toList(), channel, settled)
                    singles.clear()
                    processEnvelope(delivery, channel, settled)
                }
            }
        }
        processSingles(singles, channel, settled)
    }

    private fun processSingles(
        sends: List<PendingSend>,
        channel: Channel,
        settled: MutableSet<Long>,
    ) = sends.groupBy {
        it.target
    }.values
        .flatMap {
            it.chunked(SendBatch.MAX_SIZE)
        }
        .forEach { chunk ->
            processChunk(chunk, channel, settled)
        }

    private fun decodeDeliveries(
        messages: List<Message>,
        received: Map<Long, SendStageEvent?>,
        channel: Channel,
    ): List<PendingDelivery> = messages.groupBy {
        it.messageProperties.deliveryTag
    }.values.mapNotNull { fragments ->
        val started = metrics.commandProcessingStarted()
        runCatching {
            decodeDelivery(fragments, received, started)
        }
            .getOrElse { error ->
                settle(fragments.first(), started, channel, mutableSetOf()) {
                    throw error
                }
                null
            }
    }

    private fun payload(
        message: Message,
    ): ByteArray {
        val decoded = runCatching {
            protection.openCommand(message.body, message.messageProperties.type == SendBatch.ENVELOPE_TYPE)
        }
            .getOrElse { error ->
                if (error is AEADBadTagException) {
                    throw IllegalArgumentException("Command authentication failed", error)
                }
                throw error
            }
        require(decoded.size <= MAX_COMMAND_BYTES) {
            "Command exceeds byte limit"
        }
        return decoded
    }

    private fun decodeDelivery(
        fragments: List<Message>,
        received: Map<Long, SendStageEvent?>,
        started: Long,
    ): PendingDelivery {
        val message = fragments.first()
        require(fragments.size == 1) {
            "Producer command batches are unsupported"
        }
        require(message.body.size <= MAX_COMMAND_BYTES + MessageProtection.OVERHEAD) {
            "Command exceeds wire byte limit"
        }
        if (message.messageProperties.type == SendBatch.ENVELOPE_TYPE) {
            return decodeEnvelope(message, received, started)
        }
        val command: SendMessageCommandV1 = reader.readValue(payload(message))
        SendStageRecorder.commit(received[message.messageProperties.deliveryTag], command.requestId)
        val target = SendTarget.from(command.toSendRequest())
        metrics.commandDequeued(Duration.between(command.sentAt, OffsetDateTime.now()))
        return PendingDelivery.Single(PendingSend(message, command, target, started))
    }

    private fun decodeEnvelope(
        message: Message,
        received: Map<Long, SendStageEvent?>,
        started: Long,
    ): PendingDelivery {
        val envelope: SendMessageBatchCommandV1 = envelopeReader.readValue(payload(message))
        val commands = envelope.toCommands()
        require(
            commands.map {
                SendTarget.from(it.toSendRequest())
            }.distinct().size == 1,
        ) {
            "A send envelope must share one target"
        }
        SendStageRecorder.commit(received[message.messageProperties.deliveryTag], commands.first().requestId)
        metrics.commandDequeued(Duration.between(envelope.sentAt, OffsetDateTime.now()))
        return PendingDelivery.Envelope(message, commands, started)
    }

    private fun processEnvelope(
        envelope: PendingDelivery.Envelope,
        channel: Channel,
        settled: MutableSet<Long>,
    ) =
        settle(envelope.message, envelope.started, channel, settled) {
            runCatching {
                sendBatchService.process(envelope.commands)
            }
                .onFailure { error ->
                    if (error !is Exception || error.dependencyCondition() != null) {
                        throw error
                    }
                    logger.warn("Send envelope failed; resolving {} items in order", envelope.commands.size, error)
                    envelope.commands.forEach {
                        sendBatchService.process(listOf(it))
                    }
                }
        }

    private fun processChunk(
        chunk: List<PendingSend>,
        channel: Channel,
        settled: MutableSet<Long>,
    ) {
        runCatching {
            sendBatchService.process(
                chunk.map {
                    it.command
                },
            )
        }
            .onFailure { error ->
                if (error !is Exception) {
                    throw error
                }
                error.dependencyCondition()
                    ?.let { condition ->
                        repeat(chunk.size) {
                            metrics.commandConsumed(CommandKind.SEND, CommandConsumptionOutcome.of(condition))
                        }
                        throw CommandDependencyFailure(condition, error)
                    }
                processIndividually(chunk, error, channel, settled)
                return
            }
        acknowledge(chunk, channel, settled)
    }

    private fun processIndividually(
        chunk: List<PendingSend>,
        batchFailure: Exception,
        channel: Channel,
        settled: MutableSet<Long>,
    ) {
        logger.warn("Send batch failed; resolving {} commands individually", chunk.size, batchFailure)
        if (chunk.size == 1) {
            settle(chunk.single(), channel, settled) {
                throw batchFailure
            }
            return
        }
        chunk.forEach { pending ->
            settle(pending, channel, settled) {
                sendBatchService.process(listOf(pending.command)).single()
            }
        }
    }

    private fun acknowledge(
        chunk: List<PendingSend>,
        channel: Channel,
        settled: MutableSet<Long>,
    ) = chunk.forEach { pending ->
        settle(pending, channel, settled) {}
    }

    private fun settle(
        pending: PendingSend,
        channel: Channel,
        settled: MutableSet<Long>,
        action: () -> Unit,
    ) = settle(
        pending.message,
        pending.started,
        channel,
        settled,
        action,
    )

    private fun settle(
        message: Message,
        started: Long,
        channel: Channel,
        settled: MutableSet<Long>,
        action: () -> Unit,
    ) {
        consumeMessage(message, channel, logger, metrics, CommandKind.SEND, started, action)
        settled += message.messageProperties.deliveryTag
    }

    @RabbitListener(queues = [CommandTopology.DEAD_QUEUE])
    fun onDeadLetteredCommand(
        message: Message,
        channel: Channel,
    ) = dependencyPause.runUntilAvailable(CommandKind.DEAD_LETTER, channel) {
        consumeMessage(message = message, channel = channel, logger = logger, metrics = metrics, kind = CommandKind.DEAD_LETTER) {
            rejectDeadLettered(message)
        }
    }

    private fun rejectDeadLettered(
        message: Message,
    ) {
        val reason = DeadLetterReason.of(message.messageProperties)
        require(message.body.size <= MAX_COMMAND_BYTES + MessageProtection.OVERHEAD) {
            "Command exceeds wire byte limit"
        }
        val commands = if (message.messageProperties.type == SendBatch.ENVELOPE_TYPE) {
            envelopeReader.readValue<SendMessageBatchCommandV1>(payload(message)).toCommands()
        } else {
            listOf(reader.readValue<SendMessageCommandV1>(payload(message)))
        }
        logger.warn("Rejecting dead-lettered send commands: reason={}, commands={}", reason.wireValue, commands.size)
        commands.forEach(messageSendService::rejectDeadLettered)
    }

    private val PendingDelivery.deliveryTag: Long
        get() = when (this) {
            is PendingDelivery.Single -> send.message.messageProperties.deliveryTag
            is PendingDelivery.Envelope -> message.messageProperties.deliveryTag
        }

    companion object {
        const val MAX_COMMAND_BYTES = 65536
    }
}
