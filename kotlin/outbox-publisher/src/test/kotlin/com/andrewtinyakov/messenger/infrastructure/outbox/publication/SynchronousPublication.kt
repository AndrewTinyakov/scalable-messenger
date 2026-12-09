package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import java.time.Duration

internal class SynchronousPublication(
    private val service: OutboxPublicationService,
    private val properties: OutboxPublisherProperties,
) {
    fun publishBatch(
        trigger: OutboxClaimTrigger,
        idleWait: Duration,
    ): Int = service.publishAndWait(trigger, idleWait, properties)
}

internal fun OutboxPublicationService.publishAndWait(
    trigger: OutboxClaimTrigger,
    idleWait: Duration,
    properties: OutboxPublisherProperties = OutboxPublisherProperties(),
): Int = RoomPublications(properties)
    .use {
        publishBatch(trigger, idleWait, it).await()
    }
