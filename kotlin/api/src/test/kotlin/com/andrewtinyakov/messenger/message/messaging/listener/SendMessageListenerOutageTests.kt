package com.andrewtinyakov.messenger.message.messaging.listener

import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SEND_REQUESTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.SendResultStatus
import com.andrewtinyakov.messenger.infrastructure.database.postgresFunction
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import com.rabbitmq.client.Channel
import com.zaxxer.hikari.HikariDataSource
import io.micrometer.core.instrument.MeterRegistry
import org.jooq.SQLDialect
import org.jooq.impl.DSL
import org.jooq.impl.SQLDataType
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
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
import org.springframework.amqp.rabbit.listener.api.ChannelAwareBatchMessageListener
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.test.context.TestPropertySource
import tools.jackson.databind.ObjectMapper
import java.net.URI
import java.sql.DriverManager
import java.time.Duration
import java.time.OffsetDateTime
import java.util.concurrent.CopyOnWriteArrayList

@TestPropertySource(
    properties = [
        "spring.datasource.hikari.connection-timeout=300",
        "messenger.messaging.dependency-outage.initial-delay=100ms",
        "messenger.messaging.dependency-outage.max-delay=400ms",
    ],
)
class SendMessageListenerOutageTests
    @Autowired
    constructor(
        private val listener: SendMessageListener,
        private val mapper: ObjectMapper,
        @Qualifier("primaryPool")
        private val dataSource: HikariDataSource,
        private val registry: MeterRegistry,
    ) : MessengerIntegrationTest() {
        private val brokerUrl: String? = System.getenv("RABBITMQ_TEST_URL")
        private lateinit var connectionFactory: CachingConnectionFactory
        private lateinit var admin: RabbitAdmin
        private val sentAt = OffsetDateTime.parse("2026-12-10T10:00:00Z")

        @BeforeAll
        fun connectBroker() {
            assumeTrue(brokerUrl != null, "RABBITMQ_TEST_URL is not set")
            connectionFactory = CachingConnectionFactory(URI(brokerUrl))
            admin = RabbitAdmin(connectionFactory)
        }

        @AfterAll
        fun disconnectBroker() {
            if (::connectionFactory.isInitialized) {
                connectionFactory.destroy()
            }
        }

        @Test
        fun `a database outage holds deliveries past the delivery limit and saves them after recovery`() {
            val queues = declareQueues()
            val chat = directChat()
            val commands = List(3) {
                command(chat, "held $it")
            }
            commands.forEach {
                publish(queues.first, it)
            }
            val deliveries = CopyOnWriteArrayList<MessageProperties>()
            val pausesBefore = pauses()

            withConsumer(queues.first, deliveries) { consumer ->
                databaseUnavailable {
                    consumer.start()
                    await("three pauses") {
                        pauses() >= pausesBefore + 3
                    }
                }
                await("saved sends") {
                    commands.all {
                        status(it.requestId) == SendResultStatus.SAVED
                    }
                }
            }

            assertEquals(0L, admin.getQueueInfo(queues.second)?.messageCount)
            assertEquals(0L, admin.getQueueInfo(queues.first)?.messageCount)
            assertTrue(
                deliveries.all {
                    deliveryCount(it) == 0L
                },
                deliveries.toString(),
            )
        }

        @Test
        fun `a channel closed during the pause spends exactly one delivery attempt`() {
            val queues = declareQueues()
            val chat = directChat()
            val command = command(chat, "returned")
            publish(queues.first, command)
            val deliveries = CopyOnWriteArrayList<MessageProperties>()

            withConsumer(queues.first, deliveries) { consumer ->
                databaseUnavailable {
                    val pausesBefore = pauses()
                    consumer.start()
                    await("first pause") {
                        pauses() > pausesBefore
                    }
                    connectionFactory.resetConnection()
                    await("redelivery after the channel closed") {
                        deliveries.size >= 2
                    }
                }
                await("saved send") {
                    status(command.requestId) == SendResultStatus.SAVED
                }
            }

            assertEquals(0L, admin.getQueueInfo(queues.second)?.messageCount)
            assertEquals(0L, deliveryCount(deliveries.first()), deliveries.toString())
            assertTrue(
                deliveries.drop(1)
                    .all {
                        it.redelivered == true && deliveryCount(it) == 1L
                    },
                deliveries.toString(),
            )
        }

        private fun declareQueues(): Pair<String, String> {
            val suffix = newId()
            val queue = "outage-test.$suffix"
            val dead = "outage-test.dead.$suffix"
            admin.declareQueue(QueueBuilder.durable(dead).expires(QUEUE_EXPIRY_MILLIS).build())
            admin.declareQueue(
                QueueBuilder.durable(queue)
                    .quorum()
                    .expires(QUEUE_EXPIRY_MILLIS)
                    .deliveryLimit(1)
                    .deadLetterExchange("")
                    .deadLetterRoutingKey(dead)
                    .withArgument("x-delayed-retry-type", "failed")
                    .withArgument("x-delayed-retry-min", 100)
                    .withArgument("x-delayed-retry-max", 100)
                    .build(),
            )
            return queue to dead
        }

        private fun withConsumer(
            queue: String,
            deliveries: MutableList<MessageProperties>,
            verify: (SimpleMessageListenerContainer) -> Unit,
        ) {
            val container = SimpleMessageListenerContainer(connectionFactory)
                .apply {
                    setQueueNames(queue)
                    setAcknowledgeMode(AcknowledgeMode.MANUAL)
                    setConsumerBatchEnabled(true)
                    setBatchSize(16)
                    setPrefetchCount(16)
                    setReceiveTimeout(1)
                    setBatchReceiveTimeout(5)
                    setRecoveryInterval(100)
                    setShutdownTimeout(2000)
                    setMessageListener(
                        object : ChannelAwareBatchMessageListener {
                            override fun onMessageBatch(
                                messages: List<Message>,
                                channel: Channel?,
                            ) {
                                deliveries += messages.map {
                                    it.messageProperties
                                }
                                listener.onSendCommand(messages, requireNotNull(channel))
                            }
                        },
                    )
                    afterPropertiesSet()
                }
            try {
                verify(container)
            } finally {
                container.stop()
                container.destroy()
            }
        }

        private fun publish(
            queue: String,
            command: SendMessageCommandV1,
        ) = RabbitTemplate(connectionFactory).send(
            "",
            queue,
            Message(
                mapper.writeValueAsBytes(command),
                MessageProperties()
                    .apply {
                        contentType = MessageProperties.CONTENT_TYPE_JSON
                    },
            ),
        )

        private fun databaseUnavailable(
            during: () -> Unit,
        ) {
            setConnectionsAllowed(false)
            try {
                during()
            } finally {
                setConnectionsAllowed(true)
            }
        }

        private fun setConnectionsAllowed(
            allowed: Boolean,
        ) {
            val database = dataSource.jdbcUrl.substringAfterLast('/').substringBefore('?')
            val maintenanceUrl = dataSource.jdbcUrl.substringBeforeLast('/') + "/postgres"
            val databaseName = DSL.field(DSL.name("datname"), SQLDataType.VARCHAR)
            DriverManager.getConnection(maintenanceUrl, dataSource.username, dataSource.password)
                .use { connection ->
                    val admin = DSL.using(connection, SQLDialect.POSTGRES)
                    admin.update(DSL.table(DSL.name("pg_catalog", "pg_database")))
                        .set(DSL.field(DSL.name("datallowconn"), SQLDataType.BOOLEAN), allowed)
                        .where(databaseName.eq(database))
                        .execute()
                    if (!allowed) {
                        val pid = DSL.field(DSL.name("pid"), SQLDataType.INTEGER)
                        admin.select(postgresFunction("pg_terminate_backend", SQLDataType.BOOLEAN, pid))
                            .from(DSL.table(DSL.name("pg_catalog", "pg_stat_activity")))
                            .where(databaseName.eq(database))
                            .and(pid.ne(postgresFunction("pg_backend_pid", SQLDataType.INTEGER)))
                            .fetch()
                    }
                }
        }

        private fun pauses() = registry.find("messenger.command.dependency.pauses").tag("kind", "send").counter()?.count() ?: 0.0

        private fun status(
            requestId: String,
        ) = runCatching {
            db.select(SEND_REQUESTS.STATUS).from(SEND_REQUESTS)
                .where(SEND_REQUESTS.REQUEST_ID.eq(requestId)).fetchOne(SEND_REQUESTS.STATUS)
        }.getOrNull()

        private fun deliveryCount(
            properties: MessageProperties,
        ) = (properties.headers["x-delivery-count"] as? Number)?.toLong() ?: 0L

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

        private fun command(
            chat: String,
            body: String,
        ) = SendMessageCommandV1.create(chatId = chat, requestId = newId(), senderId = senderOf(chat), body = body, sentAt = sentAt)

        private val senders = mutableMapOf<String, String>()

        private fun senderOf(
            chat: String,
        ) = senders.getValue(chat)

        private fun directChat(): String {
            val sender = user("outage-sender-${newId().takeLast(8)}")
            val recipient = user("outage-recipient-${newId().takeLast(8)}")
            return newId()
                .also { chat ->
                    db.insertInto(CHATS, CHATS.ID, CHATS.KIND, CHATS.DIRECT_PAIR_KEY)
                        .values(chat, ChatKind.DIRECT, listOf(sender, recipient).sorted().joinToString(":"))
                        .execute()
                    db.insertInto(CHAT_MEMBERS, CHAT_MEMBERS.CHAT_ID, CHAT_MEMBERS.USER_ID)
                        .values(chat, sender)
                        .values(chat, recipient)
                        .execute()
                    senders[chat] = sender
                }
        }

        companion object {
            private const val QUEUE_EXPIRY_MILLIS = 600_000
        }
    }
