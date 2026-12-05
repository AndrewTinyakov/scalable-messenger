package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

import jdk.jfr.Enabled
import jdk.jfr.Name
import jdk.jfr.StackTrace
import jdk.jfr.Timespan

@Name("messenger.OutboxClaim")
@Enabled(false)
@StackTrace(false)
class OutboxClaimEvent : jdk.jfr.Event() {
    @JvmField
    var claimId: Long = 0

    @JvmField
    var trigger: String = ""

    @JvmField
    var result: String = ""

    @JvmField
    @Timespan(Timespan.NANOSECONDS)
    var idleWait: Long = 0

    @JvmField
    @Timespan(Timespan.NANOSECONDS)
    var begin: Long = 0

    @JvmField
    @Timespan(Timespan.NANOSECONDS)
    var statements: Long = 0

    @JvmField
    @Timespan(Timespan.NANOSECONDS)
    var commit: Long = 0

    @JvmField
    var anchors: Int = 0

    @JvmField
    var anchorLimit: Int = 0

    @JvmField
    var rows: Int = 0
}
