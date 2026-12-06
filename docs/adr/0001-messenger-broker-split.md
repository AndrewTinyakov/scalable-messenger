# RabbitMQ commands and Redis rooms

Status: accepted.

Use RabbitMQ quorum queues for send commands because Redis failover can lose an acknowledged write. Broker confirmation means queued. The SQL transaction makes the message, request result and outbox durable before the processor acknowledges the command. The extra broker hop buys durable acceptance. Partitioning spreads chats while one hot chat still has one ordering bottleneck.

Publish live room events through Redis sharded Pub/Sub. Retain bodyless recovery hints and outbox references so deleted content does not survive in application replay. SQL is authoritative for viewer-specific recovery and certified gaps. Publication can repeat after a crash. A publisher that hydrated before deletion can still emit that snapshot in flight. Packets, client memory, queued commands, backups and WAL are outside application-store purge. [Room publication tests](../../kotlin/outbox-publisher/src/test/kotlin/com/andrewtinyakov/messenger/infrastructure/redis/RoomEventPublisherIntegrationTests.kt)

A session revocation travels through the outbox so live sockets close promptly; the gateway also revalidates sessions in jittered batches as a backstop for lost or delayed events.

Wake publishers after commit. A trigger inside the writer transaction held the database-wide PostgreSQL notification lock through WAL flush and serialized writers. Lost wakeups only cost polling latency.

Ordered send envelopes reduce broker publishes during bursts while preserving individual request outcomes and conversation order through retry. Older processors cannot decode an envelope. Follow the [rollout order](../deployment.md#ordered-send-envelopes). [Envelope tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/message/service/MessageSendEnvelopeTests.kt)

Retire plaintext replay from pre-scoped-deletion deployments before claiming application-store purge completion. [Retirement procedure](../../deploy/maintenance/README.md)
