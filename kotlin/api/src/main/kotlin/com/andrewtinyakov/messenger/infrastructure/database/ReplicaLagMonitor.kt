package com.andrewtinyakov.messenger.infrastructure.database

import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.REPLICA_HEARTBEATS
import io.micrometer.core.instrument.Gauge
import io.micrometer.core.instrument.MeterRegistry
import org.jooq.SQLDialect
import org.jooq.exception.DataAccessException
import org.jooq.impl.DSL
import org.slf4j.LoggerFactory
import java.time.Duration
import javax.sql.DataSource

class ReplicaLagMonitor(
    primary: DataSource,
    replica: DataSource,
    private val properties: ReplicaProperties,
    registry: MeterRegistry,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val primary = DSL.using(primary, SQLDialect.POSTGRES)
    private val replica = DSL.using(replica, SQLDialect.POSTGRES)

    @Volatile
    var healthy: Boolean = false
        private set

    @Volatile
    var staleness: Duration? = null
        private set

    init {
        Gauge.builder("messenger.database.replica.staleness", this) {
            it.staleness?.toNanos()?.div(NANOS_PER_SECOND) ?: Double.NaN
        }
            .baseUnit("seconds")
            .register(registry)
    }

    fun check() {
        staleness = runCatching {
            val replayed = replica.select(REPLICA_HEARTBEATS.BEAT_AT).from(REPLICA_HEARTBEATS).fetchOne(REPLICA_HEARTBEATS.BEAT_AT)
            val now = primary.update(REPLICA_HEARTBEATS)
                .set(REPLICA_HEARTBEATS.BEAT_AT, DSL.currentOffsetDateTime())
                .returning(REPLICA_HEARTBEATS.BEAT_AT)
                .fetchOne(REPLICA_HEARTBEATS.BEAT_AT)
            if (replayed == null || now == null) {
                null
            } else {
                Duration.between(replayed, now).coerceAtLeast(Duration.ZERO)
            }
        }
            .getOrElse { failure ->
                if (failure !is DataAccessException) {
                    throw failure
                }
                logger.warn("Replica lag check failed", failure)
                null
            }
        healthy = staleness?.let {
            it <= properties.maxStaleness
        } == true
    }

    private companion object {
        const val NANOS_PER_SECOND = 1_000_000_000.0
    }
}
