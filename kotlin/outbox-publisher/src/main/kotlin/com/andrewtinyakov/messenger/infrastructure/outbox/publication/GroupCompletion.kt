package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.EventId
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.ExecutionException
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

internal class GroupCompletion(
    private val commit: (Collection<EventId>) -> Unit,
) {
    private val lock = ReentrantLock()
    private val waiting = ConcurrentLinkedQueue<GroupCompletionRequest>()

    fun complete(
        ids: List<EventId>,
    ) {
        val request = GroupCompletionRequest(ids)
        waiting.add(request)
        while (!request.done.isDone) {
            lock.withLock {
                if (!request.done.isDone) {
                    completeWaiting()
                }
            }
        }
        runCatching {
            request.done.get()
        }
            .getOrElse { error ->
                if (error !is ExecutionException) {
                    throw error
                }
                throw error.cause ?: error
            }
    }

    private fun completeWaiting() {
        val requests = generateSequence {
            waiting.poll()
        }.toList()
        if (requests.isEmpty()) {
            return
        }
        runCatching {
            commit(
                requests.flatMap {
                    it.ids
                },
            )
            requests.forEach {
                it.done.complete(Unit)
            }
        }
            .onFailure { error ->
                if (requests.size == 1) {
                    requests.single().done.completeExceptionally(error)
                    return
                }
                for (request in requests) {
                    runCatching {
                        commit(request.ids)
                        request.done.complete(Unit)
                    }
                        .onFailure { single ->
                            request.done.completeExceptionally(single)
                        }
                }
            }
    }
}
