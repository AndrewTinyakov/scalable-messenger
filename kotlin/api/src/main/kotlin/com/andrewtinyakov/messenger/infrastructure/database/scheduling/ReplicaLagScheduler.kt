package com.andrewtinyakov.messenger.infrastructure.database.scheduling

import com.andrewtinyakov.messenger.infrastructure.database.ReplicaLagMonitor
import org.springframework.scheduling.annotation.Scheduled

class ReplicaLagScheduler(
    private val lag: ReplicaLagMonitor,
) {
    @Scheduled(fixedDelayString = $$"${messenger.database.replica.check-interval}")
    fun sampleLag() = lag.check()
}
