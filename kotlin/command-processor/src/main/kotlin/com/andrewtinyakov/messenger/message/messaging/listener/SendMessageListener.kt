package com.andrewtinyakov.messenger.message.messaging.listener

import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageBatchCommandV1
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandKind
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.consumeMessage
import com.andrewtinyakov.messenger.infrastructure.messaging.monitoring.CommandMetrics
import com.andrewtinyakov.messenger.infrastructure.messaging.rabbit.CommandTopology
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
import com.rabbitmq.client.Channel
import org.slf4j.LoggerFactory
import org.springframework.amqp.core.Message
import org.springframework.amqp.rabbit.annotation.RabbitListener
import org.springframework.stereotype.Component
import tools.jackson.databind.ObjectMapper
import java.time.Duration
import java.time.OffsetDateTime

@Component
class SendMessageListener(
    private val messageSendService: MessageSendService,
    private val sendBatchService: MessageSendBatchService,
    private val metrics: CommandMetrics,
    mapper: ObjectMapper,
) {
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
        val singles = mutableListOf<PendingSend>()
        decodeDeliveries(messages, received, channel)
            .forEach { delivery ->
                when (delivery) {
                    is PendingDelivery.Single -> {
                        singles += delivery.send
                    }

                    is PendingDelivery.Envelope -> {
                        processSingles(singles.toList(), channel)
                        singles.clear()
                        processEnvelope(delivery, channel)
                    }
                }
            }
        processSingles(singles, channel)
    }

    private fun processSingles(
        sends: List<PendingSend>,
        channel: Channel,
    ) = sends.groupBy {
        it.target
    }.values
        .flatMap {
            it.chunked(SendBatch.MAX_SIZE)
        }
        .forEach { chunk ->
            processChunk(chunk, channel)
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
                settle(fragments.first(), started, channel) {
                    throw error
                }
                null
            }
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
        require(message.body.size <= MAX_COMMAND_BYTES) {
            "Command exceeds wire byte limit"
        }
        if (message.messageProperties.type == SendBatch.ENVELOPE_TYPE) {
            return decodeEnvelope(message, received, started)
        }
        val command: SendMessageCommandV1 = reader.readValue(message.body)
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
        val envelope: SendMessageBatchCommandV1 = envelopeReader.readValue(message.body)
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
    ) =
        settle(envelope.message, envelope.started, channel) {
            runCatching {
                sendBatchService.process(envelope.commands)
            }
                .onFailure { error ->
                    if (error !is Exception) {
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
                processIndividually(chunk, error, channel)
                return
            }
        acknowledge(chunk, channel)
    }

    private fun processIndividually(
        chunk: List<PendingSend>,
        batchFailure: Exception,
        channel: Channel,
    ) {
        logger.warn("Send batch failed; resolving {} commands individually", chunk.size, batchFailure)
        if (chunk.size == 1) {
            settle(chunk.single(), channel) {
                throw batchFailure
            }
            return
        }
        chunk.forEach { pending ->
            settle(pending, channel) {
                sendBatchService.process(listOf(pending.command)).single()
            }
        }
    }

    private fun acknowledge(
        chunk: List<PendingSend>,
        channel: Channel,
    ) = chunk.forEach { pending ->
        settle(pending, channel) {}
    }

    private fun settle(
        pending: PendingSend,
        channel: Channel,
        action: () -> Unit,
    ) = settle(
        pending.message,
        pending.started,
        channel,
        action,
    )

    private fun settle(
        message: Message,
        started: Long,
        channel: Channel,
        action: () -> Unit,
    ) =
        consumeMessage(message, channel, logger, metrics, CommandKind.SEND, started, action)

    @RabbitListener(queues = [CommandTopology.DEAD_QUEUE])
    fun onExhaustedCommand(
        message: Message,
        channel: Channel,
    ) = consumeMessage(message = message, channel = channel, logger = logger, metrics = metrics, kind = CommandKind.DEAD_LETTER) {
        val deaths = message.messageProperties.headers["x-death"] as? List<*>
        require(
            deaths?.any {
                (it as? Map<*, *>)?.get("reason")?.toString() == "delivery_limit"
            } == true,
        ) {
            "Command did not exhaust its delivery limit"
        }
        if (message.messageProperties.type == SendBatch.ENVELOPE_TYPE) {
            val envelope: SendMessageBatchCommandV1 = envelopeReader.readValue(message.body)
            envelope.toCommands().forEach(messageSendService::rejectExhausted)
        } else {
            val command: SendMessageCommandV1 = reader.readValue(message.body)
            messageSendService.rejectExhausted(command)
        }
    }

    companion object {
        const val MAX_COMMAND_BYTES = 65536
    }
}
