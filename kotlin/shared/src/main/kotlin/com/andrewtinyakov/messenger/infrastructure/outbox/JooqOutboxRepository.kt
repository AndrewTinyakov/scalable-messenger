package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSENGER_OUTBOX_EVENTS
import org.jooq.DSLContext
import org.jooq.JSONB
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository

private const val INSERT_CHUNK_SIZE = 500

@Repository
class JooqOutboxRepository(
    private val db: DSLContext,
    private val wakeup: OutboxWakeup,
) : OutboxRepository {
    override fun enqueue(
        messages: Collection<OutboxMessage>,
    ) {
        if (messages.isEmpty()) {
            return
        }
        messages.chunked(INSERT_CHUNK_SIZE)
            .forEach { chunk ->
                val insert = db.insertInto(
                    MESSENGER_OUTBOX_EVENTS,
                    MESSENGER_OUTBOX_EVENTS.ID,
                    MESSENGER_OUTBOX_EVENTS.ROOM,
                    MESSENGER_OUTBOX_EVENTS.PAYLOAD,
                    MESSENGER_OUTBOX_EVENTS.BUCKET,
                    MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER,
                )
                chunk.forEach { message ->
                    insert.values(
                        DSL.`val`(message.id.value),
                        DSL.`val`(message.room),
                        DSL.`val`(JSONB.valueOf(message.payload)),
                        DSL.`val`(message.bucket),
                        message.groupPublicationOrder?.let {
                            DSL.`val`(it)
                        } ?: DSL.defaultValue(MESSENGER_OUTBOX_EVENTS.PUBLICATION_ORDER),
                    )
                }
                val inserted = insert.execute()
                check(inserted == chunk.size) {
                    "Expected to enqueue ${chunk.size} outbox events, inserted $inserted"
                }
            }
        wakeup.afterCommit(messages)
    }
}
