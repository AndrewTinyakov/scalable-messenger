package com.andrewtinyakov.messenger.message.messaging.listener

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.generated.messaging.event.SendRejectionReason
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSENGER_OUTBOX_EVENTS
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.DependencyPause
import com.andrewtinyakov.messenger.infrastructure.messaging.monitoring.CommandMetrics
import com.andrewtinyakov.messenger.infrastructure.messaging.rabbit.DeadLetterReason
import com.andrewtinyakov.messenger.message.model.RequestId
import com.andrewtinyakov.messenger.message.service.MessageSendBatchService
import com.andrewtinyakov.messenger.message.service.MessageSendService
import com.andrewtinyakov.messenger.message.service.MessageSendStatusService
import com.andrewtinyakov.messenger.message.web.payload.SendLookupStatus
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.id.newId
import com.rabbitmq.client.Channel
import org.jooq.impl.DSL
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.springframework.amqp.core.AcknowledgeMode
import org.springframework.amqp.core.Message
import org.springframework.amqp.core.MessageProperties
import org.springframework.amqp.core.QueueBuilder
import org.springframework.amqp.rabbit.connection.CachingConnectionFactory
import org.springframework.amqp.rabbit.core.RabbitAdmin
import org.springframework.amqp.rabbit.core.RabbitTemplate
import org.springframework.amqp.rabbit.listener.SimpleMessageListenerContainer
import org.springframework.amqp.rabbit.listener.api.ChannelAwareMessageListener
import org.springframework.beans.factory.annotation.Autowired
import tools.jackson.databind.ObjectMapper
import java.net.URI
import java.time.Duration
import java.time.OffsetDateTime
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class SendMessageListenerDeadLetterTests
    @Autowired
    constructor(
        private val listener: SendMessageListener,
        private val statuses: MessageSendStatusService,
        private val mapper: ObjectMapper,
    ) : MessengerIntegrationTest() {
        private val brokerUrl: String? = System.getenv("RABBITMQ_TEST_URL")
        private lateinit var connectionFactory: CachingConnectionFactory
        private lateinit var admin: RabbitAdmin
        private lateinit var template: RabbitTemplate

        @BeforeAll
        fun connectBroker() {
            assumeTrue(brokerUrl != null, "RABBITMQ_TEST_URL is not set")
            connectionFactory = CachingConnectionFactory(URI(brokerUrl))
            admin = RabbitAdmin(connectionFactory)
            template = RabbitTemplate(connectionFactory)
        }

        @AfterAll
        fun disconnectBroker() {
            if (::connectionFactory.isInitialized) {
                connectionFactory.destroy()
            }
        }

        @Test
        fun `a command whose message TTL expires gets a terminal rejection for its sender`() {
            val queues = declareQueues()
            val command = command()

            publish(queues.first, command) {
                expiration = "1"
            }

            assertRejectedThroughDeadQueue(queues, command, DeadLetterReason.EXPIRED)
        }

        @Test
        fun `a command rejected without requeue gets a terminal rejection for its sender`() {
            val queues = declareQueues()
            val command = command()
            publish(queues.first, command) {}

            template.execute { channel ->
                val delivery = awaitValue("delivery") {
                    channel.basicGet(queues.first, false)
                }
                channel.basicReject(delivery.envelope.deliveryTag, false)
            }

            assertRejectedThroughDeadQueue(queues, command, DeadLetterReason.REJECTED)
        }

        @Test
        fun `a failed authentication tag is rejected without requeue on both queues`(
            @Autowired sends: MessageSendService,
            @Autowired batches: MessageSendBatchService,
            @Autowired metrics: CommandMetrics,
            @Autowired pause: DependencyPause,
        ) {
            val key = ByteArray(32)
            val protection = MessageProtection(mapOf(1 to key), key, 1, Duration.ofMinutes(1))
            val encrypted = SendMessageListener(sends, batches, metrics, pause, mapper, protection)
            val (queue, dead) = declareQueues()
            val rejections = LinkedBlockingQueue<Pair<String, Boolean>>()

            fun recording(
                name: String,
                delegate: Channel,
            ) = object : Channel by delegate {
                override fun basicReject(
                    deliveryTag: Long,
                    requeue: Boolean,
                ) {
                    delegate.basicReject(deliveryTag, requeue)
                    rejections.add(name to requeue)
                }
            }

            val letters = CopyOnWriteArrayList<MessageProperties>()
            consume(dead, letters) { message, channel ->
                encrypted.onDeadLetteredCommand(message, recording(dead, channel))
            }
                .use {
                    consume(queue, CopyOnWriteArrayList()) { message, channel ->
                        encrypted.onSendCommand(listOf(message), recording(queue, channel))
                    }
                        .use {
                            template.send(queue, Message(ByteArray(MessageProtection.OVERHEAD)))
                            val outcomes = List(2) {
                                rejections.poll(10, TimeUnit.SECONDS)
                            }
                            assertEquals(setOf(queue to false, dead to false), outcomes.toSet())
                        }
                }
            assertEquals(listOf(DeadLetterReason.REJECTED), letters.map(DeadLetterReason::of))
            assertEquals(0L, admin.getQueueInfo(queue)?.messageCount)
            assertEquals(0L, admin.getQueueInfo(dead)?.messageCount)
        }

        private fun assertRejectedThroughDeadQueue(
            queues: Pair<String, String>,
            command: SendMessageCommandV1,
            reason: DeadLetterReason,
        ) {
            val deliveries = CopyOnWriteArrayList<MessageProperties>()
            consume(queues.second, deliveries)
                .use {
                    await("terminal send status") {
                        status(command).status == SendLookupStatus.REJECTED
                    }
                }

            assertEquals(SendRejectionReason.PROCESSING_FAILED, status(command).reason)
            assertEquals(listOf(reason), deliveries.map(DeadLetterReason::of))
            assertEquals(
                1,
                db.fetchCount(
                    MESSENGER_OUTBOX_EVENTS,
                    DSL.jsonbGetAttributeAsText(MESSENGER_OUTBOX_EVENTS.PAYLOAD, "requestId").eq(command.requestId),
                ),
            )
            await("acknowledged dead letter") {
                admin.getQueueInfo(queues.second)?.messageCount == 0L
            }
            assertEquals(0L, admin.getQueueInfo(queues.first)?.messageCount)
        }

        private fun declareQueues(): Pair<String, String> {
            val suffix = newId()
            val queue = "dead-letter-test.$suffix"
            val dead = "dead-letter-test.dead.$suffix"
            admin.declareQueue(QueueBuilder.durable(dead).quorum().expires(QUEUE_EXPIRY_MILLIS).build())
            admin.declareQueue(
                QueueBuilder.durable(queue)
                    .quorum()
                    .expires(QUEUE_EXPIRY_MILLIS)
                    .deadLetterExchange("")
                    .deadLetterRoutingKey(dead)
                    .withArgument("x-dead-letter-strategy", "at-least-once")
                    .overflow(QueueBuilder.Overflow.rejectPublish)
                    .build(),
            )
            return queue to dead
        }

        private fun consume(
            queue: String,
            deliveries: MutableList<MessageProperties>,
            receive: (Message, Channel) -> Unit = listener::onDeadLetteredCommand,
        ): AutoCloseable {
            val container = SimpleMessageListenerContainer(connectionFactory)
                .apply {
                    setQueueNames(queue)
                    setAcknowledgeMode(AcknowledgeMode.MANUAL)
                    setPrefetchCount(1)
                    setRecoveryInterval(100)
                    setShutdownTimeout(2000)
                    setMessageListener(
                        object : ChannelAwareMessageListener {
                            override fun onMessage(
                                message: Message,
                                channel: Channel?,
                            ) {
                                deliveries += message.messageProperties
                                receive(message, requireNotNull(channel))
                            }
                        },
                    )
                    afterPropertiesSet()
                    start()
                }
            return AutoCloseable {
                container.stop()
                container.destroy()
            }
        }

        private fun publish(
            queue: String,
            command: SendMessageCommandV1,
            properties: MessageProperties.() -> Unit,
        ) = template.send(
            "",
            queue,
            Message(
                mapper.writeValueAsBytes(command),
                MessageProperties()
                    .apply {
                        contentType = MessageProperties.CONTENT_TYPE_JSON
                        properties()
                    },
            ),
        )

        private fun status(
            command: SendMessageCommandV1,
        ) = statuses.status(UserId(command.senderId), RequestId(command.requestId))

        private fun await(
            description: String,
            condition: () -> Boolean,
        ) = awaitValue(description) {
            true.takeIf {
                condition()
            }
        }

        private fun <T : Any> awaitValue(
            description: String,
            probe: () -> T?,
        ): T {
            val deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos()
            while (System.nanoTime() < deadline) {
                probe()
                    ?.let {
                        return it
                    }
                Thread.sleep(50)
            }
            error("Timed out waiting for $description")
        }

        private fun command() =
            SendMessageCommandV1.create(
                chatId = newId(),
                requestId = newId(),
                senderId = user("dead-letter-${newId().takeLast(8)}"),
                body = "dead lettered",
                sentAt = OffsetDateTime.parse("2026-12-10T10:00:00Z"),
            )

        companion object {
            private const val QUEUE_EXPIRY_MILLIS = 600_000
        }
    }
