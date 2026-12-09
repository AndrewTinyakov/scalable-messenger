package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException

class OutboxBatch(
    val claimed: Int,
    private val completed: CompletableFuture<Int>,
    val filled: Boolean = false,
) {
    fun await(): Int = runCatching {
        completed.join()
    }
        .getOrElse { error ->
            if (error is CompletionException) {
                throw error.cause ?: error
            }
            throw error
        }

    companion object {
        val EMPTY = OutboxBatch(0, CompletableFuture.completedFuture(0))
    }
}
