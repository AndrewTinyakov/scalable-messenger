package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxRetentionReason
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxStageOutcome

internal enum class RoomPublicationStop(
    val reason: OutboxRetentionReason,
    val outcome: OutboxStageOutcome,
) {
    INTERRUPTED(OutboxRetentionReason.INTERRUPTED, OutboxStageOutcome.CANCELLED),
    DEADLINE(OutboxRetentionReason.DEADLINE, OutboxStageOutcome.DEADLINE),
    PUBLISH_FAILURE(OutboxRetentionReason.PUBLISH_FAILURE, OutboxStageOutcome.FAILURE),
}
