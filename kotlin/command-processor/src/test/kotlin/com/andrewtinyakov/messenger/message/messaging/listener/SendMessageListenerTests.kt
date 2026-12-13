package com.andrewtinyakov.messenger.message.messaging.listener

import com.andrewtinyakov.messenger.generated.messaging.command.SendCommandItemV1
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageBatchCommandV1
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.CommandDependencyFailure
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.DependencyOutageProperties
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.DependencyPause
import com.andrewtinyakov.messenger.infrastructure.messaging.consumption.DependencySaturationProperties
import com.andrewtinyakov.messenger.infrastructure.messaging.monitoring.CommandMetrics
import com.andrewtinyakov.messenger.infrastructure.messaging.rabbit.DeadLetterReason
import com.andrewtinyakov.messenger.message.model.CommandResult
import com.andrewtinyakov.messenger.message.model.PreparedSend
import com.andrewtinyakov.messenger.message.model.SendBatch
import com.andrewtinyakov.messenger.message.monitoring.MessageSendMetrics
import com.andrewtinyakov.messenger.message.service.MessageSendBatchService
import com.andrewtinyakov.messenger.message.service.MessageSendPreparationService
import com.andrewtinyakov.messenger.message.service.MessageSendService
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.id.newId
import com.rabbitmq.client.Channel
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.mockito.Mockito
import org.mockito.stubbing.Answer
import org.postgresql.util.PSQLException
import org.postgresql.util.PSQLState
import org.springframework.amqp.core.Message
import org.springframework.amqp.core.MessageProperties
import org.springframework.dao.CannotAcquireLockException
import org.springframework.dao.TransientDataAccessResourceException
import org.springframework.transaction.CannotCreateTransactionException
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate
import tools.jackson.module.kotlin.jacksonObjectMapper
import java.io.IOException
import java.sql.SQLException
import java.sql.SQLTransientConnectionException
import java.time.Duration
import java.time.OffsetDateTime
import java.time.ZoneOffset

class SendMessageListenerTests {
    private val service = Mockito.mock(MessageSendService::class.java)
    private val channel = Mockito.mock(Channel::class.java)
    private val mapper = jacksonObjectMapper()
    private val metrics = SimpleMeterRegistry()
    private val transactions = RecordingTransactions()
    private val batches =
        MessageSendBatchService(
            service,
            MessageSendPreparationService(MessageProtection.plaintext),
            TransactionTemplate(transactions),
            MessageSendMetrics(metrics),
        )
    private val commandMetrics = CommandMetrics(metrics)
    private val pauses = mutableListOf<Duration>()
    private var duringPause: () -> Unit = {}
    private var now = Duration.ZERO
    private val dependencyPause = DependencyPause(
        outage = DependencyOutageProperties(),
        saturation = DependencySaturationProperties(
            pause = Duration.ofMillis(250),
            outageAfterFailures = 5,
            outageAfter = Duration.ofSeconds(2),
        ),
        metrics = commandMetrics,
        random = {
            0.5
        },
        sleep = {
            pauses += it
            now += it
            duringPause()
        },
        nanoTime = {
            now.toNanos()
        },
    )
    private val listener = SendMessageListener(service, batches, commandMetrics, dependencyPause, mapper, MessageProtection.plaintext)
    private val outage =
        CannotCreateTransactionException(
            "Could not open JDBC Connection",
            PSQLException("Connection refused", PSQLState.CONNECTION_UNABLE_TO_CONNECT),
        )
    private val saturation =
        CannotCreateTransactionException(
            "Could not open JDBC Connection",
            SQLTransientConnectionException("pool - Connection is not available, request timed out after 30000ms"),
        )

    init {
        Mockito.`when`(channel.isOpen).thenReturn(true)
    }

    private fun sends(
        commands: List<SendMessageCommandV1>,
    ): List<PreparedSend> {
        Mockito.argThat<List<PreparedSend>> { sends ->
            sends?.map(PreparedSend::command) == commands
        }
        return emptyList()
    }

    private val sender = newId()
    private val chat = newId()
    private val envelopeSentAt = OffsetDateTime.now(ZoneOffset.UTC)

    @Test
    fun `acknowledgements happen after one shared commit`() {
        val commands = listOf(command(), command())
        Mockito.`when`(service.processBatchInTransaction(sends(commands)))
            .thenAnswer {
                assertEquals(0.0, metrics.get("messenger.command.result").tag("result", "saved").counter().count())
                List(2) {
                    CommandResult.SAVED
                }
            }
        Mockito.doAnswer {
            assertEquals(1, transactions.commits)
            assertEquals(2.0, metrics.get("messenger.command.result").tag("result", "saved").counter().count())
            assertFalse(TransactionSynchronizationManager.isActualTransactionActive())
            null
        }.`when`(channel).basicAck(Mockito.anyLong(), Mockito.eq(false))

        listener.onSendCommand(
            commands.mapIndexed { index, command ->
                message(command, index + 1L)
            },
            channel,
        )

        assertEquals(1, transactions.commits)
        assertEquals(0, transactions.rollbacks)
        assertEquals(1L, metrics.get("messenger.send.batch.transaction").tag("outcome", "committed").timer().count())
        assertEquals(2.0, metrics.get("messenger.send.batch.size").tag("outcome", "committed").summary().totalAmount())
        Mockito.verify(channel).basicAck(1L, false)
        Mockito.verify(channel).basicAck(2L, false)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `malformed identity and JSON cannot poison valid peers`() {
        val valid = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(valid)))).thenReturn(listOf(CommandResult.SAVED))
        val invalid = command().copy(senderId = "invalid")
        val malformed = Message(
            "{".toByteArray(),
            MessageProperties()
                .apply {
                    deliveryTag = 3L
                },
        )

        listener.onSendCommand(listOf(message(invalid, 1L), message(valid, 2L), malformed), channel)

        assertEquals(1, transactions.commits)
        Mockito.verify(service).processBatchInTransaction(sends(listOf(valid)))
        Mockito.verifyNoMoreInteractions(service)
        Mockito.verify(channel).basicReject(1L, false)
        Mockito.verify(channel).basicAck(2L, false)
        Mockito.verify(channel).basicReject(3L, false)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `failed shared transaction falls back so a valid peer commits`() {
        val valid = command()
        val failing = command()
        Mockito.`when`(
            service.processBatchInTransaction(sends(listOf(valid, failing))),
        ).thenThrow(CannotAcquireLockException("lock wait"))
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(valid)))).thenReturn(listOf(CommandResult.SAVED))
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(failing)))).thenThrow(CannotAcquireLockException("lock wait"))

        listener.onSendCommand(listOf(message(valid, 1L), message(failing, 2L)), channel)

        assertEquals(1, transactions.commits)
        assertEquals(2, transactions.rollbacks)
        assertEquals(1.0, metrics.get("messenger.command.result").tag("result", "saved").counter().count())
        assertEquals(2L, metrics.get("messenger.send.batch.transaction").tag("outcome", "rolled_back").timer().count())
        Mockito.verify(service).processBatchInTransaction(sends(listOf(valid, failing)))
        Mockito.verify(service).processBatchInTransaction(sends(listOf(valid)))
        Mockito.verify(service).processBatchInTransaction(sends(listOf(failing)))
        Mockito.verify(channel).basicAck(1L, false)
        Mockito.verify(channel).basicReject(2L, true)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `acknowledgement failure propagates without replaying the committed batch`() {
        val first = command()
        val second = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(first, second)))).thenReturn(
            List(2) {
                CommandResult.SAVED
            },
        )
        val failure = IOException("channel closed")
        Mockito.doThrow(failure).`when`(channel).basicAck(1L, false)

        assertSame(
            failure,
            assertThrows(IOException::class.java) {
                listener.onSendCommand(listOf(message(first, 1L), message(second, 2L)), channel)
            },
        )

        assertEquals(1, transactions.commits)
        assertEquals(0, transactions.rollbacks)
        assertEquals(2.0, metrics.get("messenger.command.result").tag("result", "saved").counter().count())
        Mockito.verify(service).processBatchInTransaction(sends(listOf(first, second)))
        Mockito.verifyNoMoreInteractions(service)
        Mockito.verify(channel).basicAck(1L, false)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `commit failure cannot count a successful command result`() {
        val command = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(command)))).thenReturn(listOf(CommandResult.SAVED))
        transactions.commitFailure = CannotAcquireLockException("commit failed")

        listener.onSendCommand(listOf(message(command, 1L)), channel)

        assertEquals(0, transactions.commits)
        assertEquals(0.0, metrics.get("messenger.command.result").tag("result", "saved").counter().count())
        assertEquals(1, transactions.rollbacks)
        assertEquals(1L, metrics.get("messenger.send.batch.transaction").tag("outcome", "rolled_back").timer().count())
        Mockito.verify(channel).basicReject(1L, true)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `producer batch delivery tag is rejected once`() {
        listener.onSendCommand(listOf(message(command(), 1L), message(command(), 1L)), channel)

        assertEquals(0, transactions.commits)
        Mockito.verifyNoInteractions(service)
        Mockito.verify(channel).basicReject(1L, false)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `oversized command is rejected before decoding`() {
        val oversized = Message(
            ByteArray(SendMessageListener.MAX_COMMAND_BYTES + 1),
            MessageProperties()
                .apply {
                    deliveryTag = 1L
                },
        )

        listener.onSendCommand(listOf(oversized), channel)

        Mockito.verifyNoInteractions(service)
        Mockito.verify(channel).basicReject(1L, false)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `batch processing retains arrival order inside the transaction`() {
        val first = command().copy(requestId = "00000000000000000000000001")
        val second = command().copy(requestId = "00000000000000000000000002")
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(second, first))))
            .thenAnswer {
                assertTrue(TransactionSynchronizationManager.isActualTransactionActive())
                listOf(CommandResult.SAVED, CommandResult.SAVED)
            }

        listener.onSendCommand(listOf(message(second, 1L), message(first, 2L)), channel)

        Mockito.verify(service).processBatchInTransaction(sends(listOf(second, first)))
        Mockito.verifyNoMoreInteractions(service)
    }

    @Test
    fun `an envelope commits its items in order in one transaction and is acknowledged once`() {
        val commands = List(3) {
            command(envelopeSentAt)
        }
        Mockito.`when`(service.processBatchInTransaction(sends(commands))).thenReturn(
            List(3) {
                CommandResult.SAVED
            },
        )

        listener.onSendCommand(listOf(envelope(commands, 7L)), channel)

        assertEquals(1, transactions.commits)
        Mockito.verify(service).processBatchInTransaction(sends(commands))
        Mockito.verifyNoMoreInteractions(service)
        Mockito.verify(channel).basicAck(7L, false)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `a failed envelope resolves its items in order and stops at the first failure so later items never overtake it`() {
        val commands = List(3) {
            command(envelopeSentAt)
        }
        Mockito.`when`(service.processBatchInTransaction(sends(commands))).thenThrow(CannotAcquireLockException("lock wait"))
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(commands[0])))).thenReturn(listOf(CommandResult.SAVED))
        Mockito.`when`(
            service.processBatchInTransaction(sends(listOf(commands[1]))),
        ).thenThrow(CannotAcquireLockException("lock wait"))

        listener.onSendCommand(listOf(envelope(commands, 7L)), channel)

        val order = Mockito.inOrder(service)
        order.verify(service).processBatchInTransaction(sends(commands))
        order.verify(service).processBatchInTransaction(sends(listOf(commands[0])))
        order.verify(service).processBatchInTransaction(sends(listOf(commands[1])))
        Mockito.verifyNoMoreInteractions(service)
        Mockito.verify(channel).basicReject(7L, true)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `duplicate results of a redelivered envelope are acknowledged and counted`() {
        val commands = List(3) {
            command(envelopeSentAt)
        }
        Mockito.`when`(
            service.processBatchInTransaction(sends(commands)),
        ).thenReturn(listOf(CommandResult.DUPLICATE, CommandResult.SAVED, CommandResult.SAVED))

        listener.onSendCommand(listOf(envelope(commands, 9L)), channel)

        Mockito.verify(channel).basicAck(9L, false)
        assertEquals(1.0, metrics.get("messenger.command.result").tag("result", "duplicate").counter().count())
        assertEquals(2.0, metrics.get("messenger.command.result").tag("result", "saved").counter().count())
    }

    @Test
    fun `an envelope arriving between singles keeps delivery order across the poll`() {
        val before = command()
        val inside = List(2) {
            command(envelopeSentAt)
        }
        val after = command()
        Mockito.`when`(service.processBatchInTransaction(Mockito.anyList()))
            .thenAnswer { invocation ->
                List(invocation.getArgument<List<SendMessageCommandV1>>(0).size) {
                    CommandResult.SAVED
                }
            }

        listener.onSendCommand(listOf(message(before, 1L), envelope(inside, 2L), message(after, 3L)), channel)

        val order = Mockito.inOrder(service, channel)
        order.verify(service).processBatchInTransaction(sends(listOf(before)))
        order.verify(channel).basicAck(1L, false)
        order.verify(service).processBatchInTransaction(sends(inside))
        order.verify(channel).basicAck(2L, false)
        order.verify(service).processBatchInTransaction(sends(listOf(after)))
        order.verify(channel).basicAck(3L, false)
    }

    @Test
    fun `an envelope above the bound or without a target is rejected permanently without touching SQL`() {
        val oversized = SendMessageBatchCommandV1.create(
            chatId = chat,
            senderId = sender,
            sentAt = OffsetDateTime.now(ZoneOffset.UTC),
            items = List(SendBatch.MAX_SIZE + 1) {
                SendCommandItemV1(requestId = newId(), body = "hello")
            },
        )
        val targetless = oversized.copy(chatId = null, items = oversized.items.take(1))

        listener.onSendCommand(listOf(envelopeMessage(oversized, 1L), envelopeMessage(targetless, 2L)), channel)

        Mockito.verifyNoInteractions(service)
        Mockito.verify(channel).basicReject(1L, false)
        Mockito.verify(channel).basicReject(2L, false)
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `an exhausted envelope rejects every item that has no result`() {
        val commands = List(3) {
            command(envelopeSentAt)
        }
        val dead = MessageProperties()
            .apply {
                deliveryTag = 5L
                type = SendBatch.ENVELOPE_TYPE
                headers["x-death"] = listOf(mapOf("reason" to "delivery_limit"))
            }

        listener.onDeadLetteredCommand(Message(mapper.writeValueAsBytes(envelopeCommand(commands)), dead), channel)

        commands.forEach {
            Mockito.verify(service).rejectDeadLettered(it)
        }
        Mockito.verifyNoMoreInteractions(service)
        Mockito.verify(channel).basicAck(5L, false)
    }

    private fun envelopeCommand(
        commands: List<SendMessageCommandV1>,
    ) = SendMessageBatchCommandV1.create(
        chatId = commands.first().chatId,
        senderId = commands.first().senderId,
        sentAt = commands.first().sentAt,
        items = commands.map {
            SendCommandItemV1(requestId = it.requestId, body = it.body)
        },
    )

    private fun envelope(
        commands: List<SendMessageCommandV1>,
        tag: Long,
    ) = envelopeMessage(envelopeCommand(commands), tag)

    private fun envelopeMessage(
        envelope: SendMessageBatchCommandV1,
        tag: Long,
    ) = Message(
        mapper.writeValueAsBytes(envelope),
        MessageProperties()
            .apply {
                deliveryTag = tag
                type = SendBatch.ENVELOPE_TYPE
            },
    )

    private fun command(
        sentAt: OffsetDateTime = OffsetDateTime.now(ZoneOffset.UTC),
    ) = SendMessageCommandV1.create(
        chatId = chat,
        requestId = newId(),
        senderId = sender,
        body = "hello",
        sentAt = sentAt,
    )

    private fun message(
        command: SendMessageCommandV1,
        tag: Long,
    ) = Message(
        mapper.writeValueAsBytes(command),
        MessageProperties()
            .apply {
                deliveryTag = tag
            },
    )

    @Test
    fun `a dependency outage pauses the consumer and resumes without rejecting settled or held deliveries`() {
        val first = command()
        val other = command().copy(chatId = newId())
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(first)))).thenReturn(listOf(CommandResult.SAVED))
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(other))))
            .thenThrow(outage)
            .thenThrow(TransientDataAccessResourceException("connection lost", outage))
            .thenReturn(listOf(CommandResult.SAVED))

        listener.onSendCommand(listOf(message(first, 1L), message(other, 2L)), channel)

        Mockito.verify(service, Mockito.times(1)).processBatchInTransaction(sends(listOf(first)))
        Mockito.verify(service, Mockito.times(3)).processBatchInTransaction(sends(listOf(other)))
        Mockito.verify(channel).basicAck(1L, false)
        Mockito.verify(channel).basicAck(2L, false)
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
        assertEquals(listOf(Duration.ofSeconds(1), Duration.ofSeconds(2)), pauses)
        assertEquals(2.0, metrics.get("messenger.command.dependency.pauses").tag("kind", "send").counter().count())
        assertEquals(1L, metrics.get("messenger.command.dependency.outage").tag("kind", "send").timer().count())
        assertEquals(0.0, metrics.get("messenger.command.dependency.paused.consumers").tag("kind", "send").gauge().value())
        assertEquals(
            2.0,
            metrics.get("messenger.command.consumed").tag("kind", "send").tag("outcome", "dependency_unavailable").counter().count(),
        )
    }

    @Test
    fun `an envelope hit by an outage is held rather than resolved item by item`() {
        val commands = List(2) {
            command(envelopeSentAt)
        }
        Mockito.`when`(service.processBatchInTransaction(sends(commands)))
            .thenThrow(outage)
            .thenReturn(
                List(2) {
                    CommandResult.SAVED
                },
            )

        listener.onSendCommand(listOf(envelope(commands, 7L)), channel)

        Mockito.verify(service, Mockito.times(2)).processBatchInTransaction(sends(commands))
        Mockito.verifyNoMoreInteractions(service)
        Mockito.verify(channel).basicAck(7L, false)
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
        assertEquals(1, pauses.size)
    }

    @Test
    fun `a closed channel ends the pause and leaves redelivery to the broker`() {
        val command = command()
        Mockito.`when`(channel.isOpen).thenReturn(false)
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(command)))).thenThrow(outage)

        val thrown = assertThrows(CommandDependencyFailure::class.java) {
            listener.onSendCommand(listOf(message(command, 1L)), channel)
        }

        assertSame(outage, thrown.cause)
        assertTrue(pauses.isEmpty())
        Mockito.verify(channel).isOpen
        Mockito.verifyNoMoreInteractions(channel)
    }

    @Test
    fun `an exhausted command waits out an outage before it is rejected`() {
        val command = command()
        val dead = MessageProperties()
            .apply {
                deliveryTag = 6L
                headers["x-death"] = listOf(mapOf("reason" to "delivery_limit"))
            }
        Mockito.doThrow(outage).doNothing().`when`(service).rejectDeadLettered(command)

        listener.onDeadLetteredCommand(Message(mapper.writeValueAsBytes(command), dead), channel)

        Mockito.verify(service, Mockito.times(2)).rejectDeadLettered(command)
        Mockito.verify(channel).basicAck(6L, false)
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
        assertEquals(1.0, metrics.get("messenger.command.dependency.pauses").tag("kind", "dead_letter").counter().count())
    }

    @Test
    fun `pool saturation pauses briefly without growing the outage backoff or spending an attempt`() {
        val command = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(command))))
            .thenThrow(saturation)
            .thenThrow(saturation)
            .thenThrow(saturation)
            .thenReturn(listOf(CommandResult.SAVED))

        listener.onSendCommand(listOf(message(command, 1L)), channel)

        Mockito.verify(channel).basicAck(1L, false)
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
        assertEquals(
            List(3) {
                Duration.ofMillis(250)
            },
            pauses,
        )
        assertEquals(3.0, metrics.get("messenger.command.dependency.saturation.pauses").tag("kind", "send").counter().count())
        assertEquals(0.0, metrics.get("messenger.command.dependency.pauses").tag("kind", "send").counter().count())
        assertEquals(0L, metrics.get("messenger.command.dependency.outage").tag("kind", "send").timer().count())
        assertEquals(0.0, metrics.get("messenger.command.dependency.saturated.consumers").tag("kind", "send").gauge().value())
    }

    @Test
    fun `shutdown during a pause leaves held deliveries unsettled instead of retrying against a closing pool`() {
        val command = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(command))))
            .thenThrow(outage)
            .thenThrow(
                CannotCreateTransactionException("Could not open JDBC Connection", SQLException("HikariDataSource has been closed.")),
            )
        duringPause = dependencyPause::stop

        val thrown = assertThrows(CommandDependencyFailure::class.java) {
            listener.onSendCommand(listOf(message(command, 1L)), channel)
        }

        assertSame(outage, thrown.cause)
        assertEquals(1, pauses.size)
        Mockito.verify(service, Mockito.times(1)).processBatchInTransaction(sends(listOf(command)))
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
        Mockito.verify(channel, Mockito.never()).basicAck(Mockito.anyLong(), Mockito.anyBoolean())
    }

    @Test
    fun `a stopped consumer does not pause for a new outage`() {
        val command = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(command)))).thenThrow(outage)
        dependencyPause.stop()

        assertThrows(CommandDependencyFailure::class.java) {
            listener.onSendCommand(listOf(message(command, 1L)), channel)
        }

        assertTrue(pauses.isEmpty())
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
    }

    @Test
    fun `every dead-letter reason rejects an identifiable command`() {
        val commands = DeadLetterReason.entries.associateWith {
            command()
        }
        commands.entries.forEachIndexed { index, (reason, command) ->
            listener.onDeadLetteredCommand(deadLetter(command, 10L + index, reason.wireValue), channel)
        }

        commands.values.forEach {
            Mockito.verify(service).rejectDeadLettered(it)
        }
        commands.keys.indices.forEach {
            Mockito.verify(channel).basicAck(10L + it, false)
        }
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
    }

    @Test
    fun `a dead letter without a known reason or command is discarded without a result`() {
        listener.onDeadLetteredCommand(deadLetter(command(), 1L, "unknown"), channel)
        listener.onDeadLetteredCommand(
            Message(
                "{".toByteArray(),
                MessageProperties()
                    .apply {
                        deliveryTag = 2L
                        headers["x-death"] = listOf(mapOf("reason" to "expired"))
                    },
            ),
            channel,
        )

        Mockito.verifyNoInteractions(service)
        Mockito.verify(channel).basicReject(1L, false)
        Mockito.verify(channel).basicReject(2L, false)
    }

    @Test
    fun `persistent saturation escalates to the outage backoff after the configured failures`() {
        val command = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(command))))
            .thenThrow(saturation, saturation, saturation, saturation, saturation, saturation)
            .thenReturn(listOf(CommandResult.SAVED))

        listener.onSendCommand(listOf(message(command, 1L)), channel)

        assertEquals(
            List(4) {
                Duration.ofMillis(250)
            } + listOf(Duration.ofSeconds(1), Duration.ofSeconds(2)),
            pauses,
        )
        assertEquals(4.0, metrics.get("messenger.command.dependency.saturation.pauses").tag("kind", "send").counter().count())
        assertEquals(2.0, metrics.get("messenger.command.dependency.pauses").tag("kind", "send").counter().count())
        assertEquals(1L, metrics.get("messenger.command.dependency.outage").tag("kind", "send").timer().count())
        assertEquals(0.0, pausedConsumers())
        Mockito.verify(channel).basicAck(1L, false)
        Mockito.verify(channel, Mockito.never()).basicReject(Mockito.anyLong(), Mockito.anyBoolean())
    }

    @Test
    fun `saturation lasting past the configured time escalates before the failure count`() {
        val command = command()
        val slowSaturation = Answer<List<CommandResult>> {
            now += Duration.ofMillis(1500)
            throw saturation
        }
        Mockito.doAnswer(slowSaturation)
            .doAnswer(slowSaturation)
            .doAnswer(slowSaturation)
            .doReturn(listOf(CommandResult.SAVED))
            .`when`(service)
            .processBatchInTransaction(sends(listOf(command)))

        listener.onSendCommand(listOf(message(command, 1L)), channel)

        assertEquals(listOf(Duration.ofMillis(250), Duration.ofMillis(250), Duration.ofSeconds(1)), pauses)
        Mockito.verify(channel).basicAck(1L, false)
    }

    @Test
    fun `settling a delivery restarts the saturation streak`() {
        val first = command()
        val second = command().copy(chatId = newId())
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(first))))
            .thenThrow(saturation, saturation, saturation, saturation)
            .thenReturn(listOf(CommandResult.SAVED))
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(second))))
            .thenThrow(saturation)
            .thenReturn(listOf(CommandResult.SAVED))

        listener.onSendCommand(listOf(message(first, 1L), message(second, 2L)), channel)

        assertEquals(
            List(5) {
                Duration.ofMillis(250)
            },
            pauses,
        )
        assertEquals(0.0, metrics.get("messenger.command.dependency.pauses").tag("kind", "send").counter().count())
        Mockito.verify(channel).basicAck(1L, false)
        Mockito.verify(channel).basicAck(2L, false)
    }

    @Test
    fun `the paused consumer gauge stays raised across retries until processing succeeds`() {
        val command = command()
        val observed = mutableListOf<Double>()
        Mockito.doAnswer {
            observed += pausedConsumers()
            throw outage
        }
            .doAnswer {
                observed += pausedConsumers()
                throw saturation
            }
            .doAnswer {
                observed += pausedConsumers()
                throw outage
            }
            .doAnswer {
                observed += pausedConsumers()
                listOf(CommandResult.SAVED)
            }.`when`(service).processBatchInTransaction(sends(listOf(command)))
        duringPause = {
            observed += pausedConsumers()
        }

        listener.onSendCommand(listOf(message(command, 1L)), channel)

        assertEquals(listOf(0.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0), observed)
        assertEquals(0.0, pausedConsumers())
    }

    @Test
    fun `the paused consumer gauge clears when the consumer exits during an outage`() {
        val command = command()
        Mockito.`when`(service.processBatchInTransaction(sends(listOf(command)))).thenThrow(outage)
        Mockito.`when`(channel.isOpen).thenReturn(true, true, false)

        assertThrows(CommandDependencyFailure::class.java) {
            listener.onSendCommand(listOf(message(command, 1L)), channel)
        }

        assertEquals(2, pauses.size)
        assertEquals(0.0, pausedConsumers())
    }

    private fun pausedConsumers() =
        metrics.get("messenger.command.dependency.paused.consumers").tag("kind", "send").gauge().value()

    private fun deadLetter(
        command: SendMessageCommandV1,
        tag: Long,
        reason: String,
    ) = Message(
        mapper.writeValueAsBytes(command),
        MessageProperties()
            .apply {
                deliveryTag = tag
                headers["x-death"] = listOf(mapOf("reason" to reason))
            },
    )
}
