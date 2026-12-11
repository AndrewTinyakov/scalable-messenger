package com.andrewtinyakov.messenger.infrastructure.database

import org.springframework.jdbc.datasource.lookup.AbstractRoutingDataSource
import org.springframework.transaction.support.TransactionSynchronizationManager
import javax.sql.DataSource

class ApiRoutingDataSource(
    primary: DataSource,
    grpc: DataSource,
    replica: DataSource?,
) : AbstractRoutingDataSource() {
    private val route = ThreadLocal<DatabaseRoute>()

    init {
        setDefaultTargetDataSource(primary)
        setTargetDataSources(
            buildMap<Any, Any> {
                put(DatabaseRoute.GRPC, grpc)
                if (replica != null) {
                    put(DatabaseRoute.REPLICA, replica)
                }
            },
        )
        setLenientFallback(false)
    }

    override fun determineCurrentLookupKey(): Any? = route.get()

    fun <T> onReplica(
        block: () -> T,
    ): T = on(DatabaseRoute.REPLICA, block)

    fun <T> onGrpc(
        block: () -> T,
    ): T = on(DatabaseRoute.GRPC, block)

    private fun <T> on(
        target: DatabaseRoute,
        block: () -> T,
    ): T {
        check(route.get() == null) {
            "Database routing cannot be nested"
        }
        check(!TransactionSynchronizationManager.hasResource(this)) {
            "Database routing must start before acquiring a transactional connection"
        }
        route.set(target)
        return try {
            block()
        } finally {
            route.remove()
        }
    }
}
