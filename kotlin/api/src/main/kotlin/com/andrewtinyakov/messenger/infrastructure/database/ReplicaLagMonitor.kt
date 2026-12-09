package com.andrewtinyakov.messenger.infrastructure.database

import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.REPLICA_HEARTBEATS
import io.micrometer.core.instrument.Gauge
import io.micrometer.core.instrument.MeterRegistry
import org.jooq.SQLDialect
import org.jooq.exception.DataAccessException
import org.jooq.impl.DSL
import org.jooq.impl.SQLDataType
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
    var servableUntilNanos: Long? = null
        private set

    val healthy: Boolean
        get() = servableUntilNanos?.let {
            System.nanoTime() - it < 0
        } == true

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
        val sampledAt = System.nanoTime()
        val measured = runCatching {
            val replayed = replica.select(REPLICA_HEARTBEATS.BEAT_AT).from(REPLICA_HEARTBEATS).fetchOne(REPLICA_HEARTBEATS.BEAT_AT)
            val now = primary.update(REPLICA_HEARTBEATS)
                .set(REPLICA_HEARTBEATS.BEAT_AT, postgresFunction("clock_timestamp", SQLDataType.TIMESTAMPWITHTIMEZONE))
                .returning(REPLICA_HEARTBEATS.BEAT_AT)
                .fetchOne(REPLICA_HEARTBEATS.BEAT_AT)
            if (replayed == null || now == null) {
                null
            } else {
                Duration.between(replayed, now)
                    .takeUnless {
                        it.isNegative
                    }
            }
        }
            .getOrElse { failure ->
                if (failure !is DataAccessException) {
                    throw failure
                }
                logger.warn("Replica lag check failed", failure)
                null
            }
        staleness = measured
        servableUntilNanos = measured?.takeIf {
            it <= properties.maxStaleness
        }
            ?.let {
                sampledAt + properties.maxStaleness.minus(it).toNanos()
            }
    }

    private companion object {
        const val NANOS_PER_SECOND = 1_000_000_000.0
    }
}
