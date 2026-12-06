# Durable sends through RabbitMQ, one SQL transaction and an outbox

Status: accepted.

Use RabbitMQ quorum queues for send commands because Redis failover can lose an acknowledged write. Broker confirmation means queued. The SQL transaction makes the message, request result and outbox durable before the processor acknowledges the command. The extra broker hop buys durable acceptance. Partitioning spreads chats while one hot chat still has one ordering bottleneck.

Ordered send envelopes reduce broker publishes during bursts while preserving individual request outcomes and conversation order through retry. [Envelope tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/message/service/MessageSendEnvelopeTests.kt)

Forward through the same send transaction so retries keep their guarantees and the sender's access is checked when the copy is saved. [Forward tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/message/service/MessageForwardTests.kt)

Wake outbox publishers after commit. A trigger inside the writer transaction held the database-wide PostgreSQL notification lock through WAL flush and serialized writers. Lost wakeups only cost polling latency.
