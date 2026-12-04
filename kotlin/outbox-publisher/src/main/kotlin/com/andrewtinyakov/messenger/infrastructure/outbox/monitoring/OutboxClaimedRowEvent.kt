package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

import jdk.jfr.Enabled
import jdk.jfr.Name
import jdk.jfr.StackTrace
import jdk.jfr.Timestamp

@Name("messenger.OutboxClaimedRow")
@Enabled(false)
@StackTrace(false)
class OutboxClaimedRowEvent : jdk.jfr.Event() {
    @JvmField
    var claimId: Long = 0

    @JvmField
    var eventId: String = ""

    @JvmField
    var role: String = ""

    @JvmField
    var groupRoom: String? = null

    @JvmField
    var publicationOrder: Long = 0

    @JvmField
    var attempt: Int = 0

    @JvmField
    @Timestamp(Timestamp.MILLISECONDS_SINCE_EPOCH)
    var createdAt: Long = 0

    @JvmField
    @Timestamp(Timestamp.MILLISECONDS_SINCE_EPOCH)
    var previousLeaseUntil: Long = 0
}
