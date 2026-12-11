# Durable sends through RabbitMQ, one SQL transaction and an outbox

Status: accepted.

Use RabbitMQ quorum queues for send commands because Redis failover can lose an acknowledged write. Broker confirmation means queued. The SQL transaction makes the message, request result and outbox durable before the processor acknowledges the command. The extra broker hop buys durable acceptance. Partitioning spreads chats while one hot chat still has one ordering bottleneck.

Ordered send envelopes reduce broker publishes during bursts while preserving individual request outcomes and conversation order through retry. [Envelope tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/message/service/MessageSendEnvelopeTests.kt)

Forward through the same send transaction so retries keep their guarantees and the sender's access is checked when the copy is saved. [Forward tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/message/service/MessageForwardTests.kt)

Wake outbox publishers after commit. A trigger inside the writer transaction held the database-wide PostgreSQL notification lock through WAL flush and serialized writers. Lost wakeups only cost polling latency.

Claim outbox work in one SQL statement: the oldest claimable room heads, skipping locked rows, plus each room's next events up to the per-room limit. Among the oldest claimable events it selects, each room's first event is leased before any room's second, and no room exceeds the per-room limit. Under load, claim time came from one round trip per group room rather than from query cost. A publisher keeps a bounded number of rooms and rows in flight. It claims again right away only while the previous claim filled one of its limits, waiting for a refill of free slots, so slow rooms hold back other rooms only once they occupy most of the slots. Otherwise it waits for a commit wakeup or for a group room to finish, because a finished user room unblocks nothing. With several publishers, each commit wakes all of them, and claims that found nothing cost a transaction each. A group publishes one claimed prefix at a time, and an unpublished earlier event still blocks later ones. [Claim tests](../../kotlin/outbox-publisher/src/test/kotlin/com/andrewtinyakov/messenger/infrastructure/outbox/OutboxClaimRepositoryTests.kt) · [Pipeline tests](../../kotlin/outbox-publisher/src/test/kotlin/com/andrewtinyakov/messenger/infrastructure/outbox/publication/RoomPublicationsTests.kt)
