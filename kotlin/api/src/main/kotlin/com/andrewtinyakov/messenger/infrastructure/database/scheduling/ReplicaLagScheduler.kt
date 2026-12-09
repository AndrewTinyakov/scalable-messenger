package com.andrewtinyakov.messenger.infrastructure.database.scheduling

import com.andrewtinyakov.messenger.infrastructure.database.ReplicaLagMonitor
import com.andrewtinyakov.messenger.infrastructure.database.ReplicaProperties
import org.springframework.scheduling.annotation.SchedulingConfigurer
import org.springframework.scheduling.config.ScheduledTaskRegistrar

class ReplicaLagScheduler(
    private val lag: ReplicaLagMonitor,
    private val properties: ReplicaProperties,
) : SchedulingConfigurer {
    override fun configureTasks(
        registrar: ScheduledTaskRegistrar,
    ) = registrar.addFixedDelayTask(lag::check, properties.checkInterval)
}
