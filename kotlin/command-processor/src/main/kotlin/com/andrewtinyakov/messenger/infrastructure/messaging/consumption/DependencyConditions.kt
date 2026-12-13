package com.andrewtinyakov.messenger.infrastructure.messaging.consumption

import org.springframework.dao.DataAccessResourceFailureException
import org.springframework.dao.RecoverableDataAccessException
import org.springframework.dao.TransientDataAccessResourceException
import org.springframework.transaction.CannotCreateTransactionException
import org.springframework.transaction.TransactionSystemException
import java.sql.SQLException
import java.sql.SQLNonTransientConnectionException
import java.sql.SQLRecoverableException
import java.sql.SQLTransientConnectionException

private const val MAX_FAILURES = 64
private const val CONNECTION_EXCEPTION_CLASS = "08"
private const val INSUFFICIENT_RESOURCES_CLASS = "53"
private const val PROTOCOL_VIOLATION_STATE = "08P01"
private const val BOUNCER_QUERY_WAIT_TIMEOUT = "query_wait_timeout"
private val SERVER_UNAVAILABLE_STATES = setOf("57P01", "57P02", "57P03")

internal fun Throwable.dependencyCondition(): DependencyCondition? {
    (this as? CommandDependencyFailure)?.let {
        return it.condition
    }
    val causes = failureGraph()
    val sqlFailures = causes.filterIsInstance<SQLException>()
    if (sqlFailures.isNotEmpty()) {
        return when {
            sqlFailures.any {
                it.signalsUnavailableServer()
            } -> DependencyCondition.UNAVAILABLE

            sqlFailures.any {
                it.signalsSaturation()
            } -> DependencyCondition.SATURATED

            else -> null
        }
    }
    return DependencyCondition.UNAVAILABLE.takeIf {
        causes.any {
            it is CannotCreateTransactionException ||
                it is DataAccessResourceFailureException ||
                it is TransientDataAccessResourceException ||
                it is RecoverableDataAccessException
        }
    }
}

private fun Throwable.failureGraph(): List<Throwable> {
    val seen = mutableListOf<Throwable>()
    val pending = ArrayDeque(listOf(this))
    while (pending.isNotEmpty() && seen.size < MAX_FAILURES) {
        val failure = pending.removeFirst()
        if (seen.any {
                it === failure
            }
        ) {
            continue
        }
        seen += failure
        failure.cause?.let(pending::addLast)
        (failure as? TransactionSystemException)?.applicationException?.let(pending::addLast)
        (failure as? SQLException)?.nextException?.let(pending::addLast)
        failure.suppressed.forEach(pending::addLast)
    }
    return seen
}

private fun SQLException.signalsSaturation(): Boolean =
    isPoolAcquisitionTimeout() || isBouncerWaitTimeout() || isPoolTimeoutOverBouncerWait()

private fun SQLException.isPoolTimeoutOverBouncerWait(): Boolean =
    this is SQLTransientConnectionException && (cause as? SQLException)?.isBouncerWaitTimeout() == true

private fun SQLException.isPoolAcquisitionTimeout(): Boolean =
    this is SQLTransientConnectionException && sqlState == null && cause == null

private fun SQLException.isBouncerWaitTimeout(): Boolean =
    sqlState == PROTOCOL_VIOLATION_STATE && message?.contains(BOUNCER_QUERY_WAIT_TIMEOUT) == true

private fun SQLException.signalsUnavailableServer(): Boolean {
    if (signalsSaturation()) {
        return false
    }
    if (this is SQLTransientConnectionException || this is SQLNonTransientConnectionException || this is SQLRecoverableException) {
        return true
    }
    val state = sqlState ?: return false
    return state.startsWith(CONNECTION_EXCEPTION_CLASS) ||
        state.startsWith(INSUFFICIENT_RESOURCES_CLASS) ||
        state in SERVER_UNAVAILABLE_STATES
}
