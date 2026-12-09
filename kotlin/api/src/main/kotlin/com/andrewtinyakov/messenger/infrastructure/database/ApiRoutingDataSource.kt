package com.andrewtinyakov.messenger.infrastructure.database

import org.springframework.jdbc.datasource.lookup.AbstractRoutingDataSource
import org.springframework.transaction.support.TransactionSynchronizationManager
import javax.sql.DataSource

class ApiRoutingDataSource(
    primary: DataSource,
    grpc: DataSource,
    replica: DataSource?,
) : AbstractRoutingDataSource() {
    private val route = ThreadLocal<String>()

    init {
        setDefaultTargetDataSource(primary)
        setTargetDataSources(
            buildMap<Any, Any> {
                put(GRPC, grpc)
                if (replica != null) {
                    put(REPLICA, replica)
                }
            },
        )
        setLenientFallback(false)
    }

    override fun determineCurrentLookupKey(): Any? = route.get()

    fun <T> onReplica(
        block: () -> T,
    ): T = on(REPLICA, block)

    fun <T> onGrpc(
        block: () -> T,
    ): T = on(GRPC, block)

    private fun <T> on(
        target: String,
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

    private companion object {
        const val GRPC = "grpc"
        const val REPLICA = "replica"
    }
}
