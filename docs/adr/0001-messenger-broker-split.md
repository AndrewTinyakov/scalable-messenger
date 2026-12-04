# RabbitMQ commands and Redis rooms

Status: accepted.

RabbitMQ quorum queues carry send requests. Return `queued` after publisher confirmation, and acknowledge consumed commands after the SQL transaction commits. The transaction stores the message, scoped request result, chat sequence, and outbox events together.

Redis sharded Pub/Sub carries live room events. The transactional outbox stores bodyless message references. The publisher hydrates current globally visible message rows once per bounded batch, sharing the result across recipient rooms. It withholds quote text from shared frames because personal visibility differs between viewers.

V16 removed the trigger that notified publishers inside each outbox writer's transaction. PostgreSQL holds a database-wide notification lock through the WAL flush, so the trigger serialized those commits. The application now coalesces wakeups and sends them in a separate transaction after the write commits. Wakeups carry no data and can use asynchronous commit. Publishers find the committed rows on their next poll if a wakeup is lost.

A single script appends a bodyless recovery hint to bounded Stream history and publishes the full ephemeral live event in the same cluster slot. Publication retries retain the event ID. Outbox publication can repeat after a crash, so consumers deduplicate. Hint replay coalesces work per chat and requires bounded viewer-authorized SQL recovery. SQL remains authoritative for complete catch-up, including certified deletion gaps. Control events such as membership revocation retain their order during coalescing.

Message content no longer persists in outbox or Stream history. A publisher can hydrate before deletion and publish that snapshot afterward; this is an in-flight response, subject to client revision and visibility reconciliation. This decision does not promise retroactive erasure of network packets, browser memory, unacknowledged Rabbit commands, WAL or backups. Existing plaintext replay must be retired during the deployment procedure before claiming application-store purge completion.

RabbitMQ was chosen because Redis replication can lose an acknowledged command during failover. Redis history is expendable after SQL commit. This adds a broker and processing hop; it does not prove any device applied a message. Queue partitioning spreads chats, while a hot chat or room still has one ordering or fanout bottleneck.

## Publisher wakeups and completion

The writer schedules a PostgreSQL `NOTIFY` after commit. This keeps the notification's commit lock outside the transaction that enqueues durable events. Each process coalesces signals into one running notification and at most one pending notification. Notifications carry no data and use a separate transaction with `synchronous_commit=off`. Publishers poll for committed outbox rows if a notification is lost. Each publisher runs one claim loop on the poll interval through the pooled connection. A separate thread owns the direct `LISTEN` connection and wakes the claim loop early through a single coalesced signal. Its connect and statement waits use JDBC timeouts. PgJDBC drops the read timeout after the first byte of a notification, so a watchdog aborts any listener read that outlives the poll interval plus twice `listen-timeout`, and an idle connection is probed once per `listen-timeout`. A listener that cannot connect, hangs or reconnects only loses early wakeups, and a failing claim leaves a healthy listener connected.

When a room finishes, the publisher commits its completion with any others already waiting. Rooms still publishing can finish independently. If a shared completion commit fails, the publisher retries each room individually so a lost lease only retains that room's outbox rows.

The publisher looks up sender names once per batch to build each group's compact latest value. The room script publishes it on the group's latest channel in the same call as the live event and keeps it out of the replay stream; see [ADR 0006](0006-latest-subscriptions.md).

## Ordered send envelopes

A burst of sends to one conversation can travel as one `send_batch` frame and one RabbitMQ command, the send envelope, instead of one frame and one command per message. The gateway publishes the whole envelope on the target's partition and reports `queued` for each item after one publisher confirm. The processor decodes it by its AMQP type, expands it to the per-item commands, and runs them through the existing batch transaction, so request deduplication, membership checks, per-item rejection and the single transaction with consecutive chat sequences are unchanged. The envelope is acknowledged after that commit.

The processor checks the body of every send, single or enveloped, for text PostgreSQL cannot store, an embedded NUL, before any sequence is allocated or a direct chat is created. Such a send is rejected with the existing `PROCESSING_FAILED` reason, so its neighbours commit and older clients decode the result. A forward is exempt because it saves the stored source body. An edit with such a body fails field validation.

If the transaction fails, the processor resolves the items one at a time in envelope order and stops at the first failure, so a later item never commits ahead of an earlier one. Redelivery then repeats the committed items as duplicates and continues from the failed one. An envelope that exhausts its delivery limit rejects each item that still has no result with `PROCESSING_FAILED`, in order. Results, events and `/sends` status stay per request ID, so a client reconciles an envelope item by item and resends only the unresolved suffix.

The capability is negotiated at the WebSocket handshake. The gateway lists the `messenger-send-batch.v1` subprotocol only when `WS_SEND_BATCH_MAX_ITEMS` enables envelopes, and accepts `send_batch` only on a connection that selected it. Browsers offer it first, so a gateway that lacks it selects `messenger` and the client keeps sending single frames. The gateway never publishes an envelope before every processor can decode one, because an older processor would dead-letter it. Deploy processors first, then enable the gateway flag, then deploy clients. Disabling the flag stops new envelopes at once; envelopes already queued still drain.

An envelope is bounded by 16 items and by the 64 KiB publication limit that single commands already obey. A send frame is limited to 32 KiB, so the client caps each envelope at eight items and 24 KB. The rate limiter charges one send per item. An envelope holds one conversation's items only, so it cannot carry a conversation's saved chat and its draft together. This decision adds no cross-conversation ordering and no new durable table: the request results table remains the terminal record.
