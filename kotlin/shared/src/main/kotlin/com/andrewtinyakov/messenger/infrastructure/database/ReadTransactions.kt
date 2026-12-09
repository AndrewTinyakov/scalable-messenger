package com.andrewtinyakov.messenger.infrastructure.database

import com.andrewtinyakov.messenger.infrastructure.database.monitoring.DatabaseMetrics
import org.jooq.DSLContext
import org.jooq.impl.DSL
import org.springframework.beans.factory.ObjectProvider
import org.springframework.dao.DataAccessResourceFailureException
import org.springframework.dao.TransientDataAccessException
import org.springframework.stereotype.Component
import org.springframework.transaction.CannotCreateTransactionException
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

@Component
class ReadTransactions(
    transactionManager: PlatformTransactionManager,
    private val db: DSLContext,
    replicaRoute: ObjectProvider<ReplicaRoute>,
    private val metrics: DatabaseMetrics,
) {
    private val readOnly = TransactionTemplate(transactionManager)
        .apply {
            isReadOnly = true
        }
    private val replicaRoute = replicaRoute.getIfAvailable()

    fun <T> primary(
        snapshot: Boolean = false,
        block: () -> T,
    ): T = read(snapshot, block)

    fun <T> primaryStatement(
        block: () -> T,
    ): T {
        check(!TransactionSynchronizationManager.isActualTransactionActive()) {
            "A primary statement must start outside a transaction"
        }
        return block()
    }

    fun <T : Any> replica(
        snapshot: Boolean = false,
        block: () -> T?,
    ): T? {
        val route = replicaRoute
        val deadline = route?.servableUntilNanos()
            ?.takeIf {
                System.nanoTime() - it < 0
            } ?: return null.also {
            metrics.replicaRead(ReplicaReadOutcome.UNAVAILABLE)
        }
        check(!TransactionSynchronizationManager.isActualTransactionActive()) {
            "A replica read must start outside a transaction"
        }
        return runCatching {
            val result = route.on {
                read(snapshot, block)
            }
            val outcome = when {
                System.nanoTime() - deadline >= 0 -> ReplicaReadOutcome.EXPIRED
                result == null -> ReplicaReadOutcome.REJECTED
                else -> ReplicaReadOutcome.SERVED
            }
            metrics.replicaRead(outcome)
            result.takeIf {
                outcome == ReplicaReadOutcome.SERVED
            }
        }
            .getOrElse { failure ->
                when (failure) {
                    is DataAccessResourceFailureException, is CannotCreateTransactionException, is TransientDataAccessException -> {
                        metrics.replicaRead(ReplicaReadOutcome.FAILED)
                        null
                    }

                    else -> {
                        throw failure
                    }
                }
            }
    }

    private fun <T> read(
        snapshot: Boolean,
        block: () -> T,
    ): T = readOnly.execute {
        if (snapshot) {
            db.batch(
                db.setLocal(DSL.name("transaction_isolation"), DSL.inline("repeatable read")),
                db.setLocal(DSL.name("transaction_read_only"), DSL.inline("on")),
            ).execute()
        }
        block()
    }
}
