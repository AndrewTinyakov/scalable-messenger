package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.MAX_EVENT_BYTES
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import org.slf4j.LoggerFactory
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

class RoomPublications(
    properties: OutboxPublisherProperties,
    private val roomFinished: () -> Unit = {},
) : AutoCloseable {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val roomCapacity = properties.concurrency
    private val rowCapacity = minOf(properties.batchSize, properties.batchBytes / MAX_EVENT_BYTES)
    private val lock = ReentrantLock()
    private val released = lock.newCondition()
    private var freeRooms = roomCapacity
    private var freeRows = rowCapacity
    private val executor: ExecutorService = Executors.newThreadPerTaskExecutor(
        Thread.ofVirtual().name("outbox-publication").factory(),
    )

    fun reserve(
        minimumRooms: Int,
    ): RoomReservation = lock.withLock {
        val wanted = minimumRooms.coerceIn(1, roomCapacity)
        while (freeRooms < wanted || freeRows < wanted) {
            released.await()
        }
        RoomReservation(rooms = freeRooms, rows = freeRows)
            .also {
                freeRooms = 0
                freeRows = 0
            }
    }

    fun cancel(
        reservation: RoomReservation,
    ) {
        release(reservation.rooms, reservation.rows)
    }

    fun <T> start(
        reservation: RoomReservation,
        rooms: List<RoomTask<T>>,
    ): CompletableFuture<List<T>> {
        val rows = rooms.sumOf(RoomTask<T>::rows)
        check(rooms.size <= reservation.rooms) {
            "Claimed rooms exceed their reservation"
        }
        check(rows <= reservation.rows) {
            "Claimed rows exceed their reservation"
        }
        release(reservation.rooms - rooms.size, reservation.rows - rows)
        val futures = rooms.map { room ->
            CompletableFuture.supplyAsync({ room.publish() }, executor)
                .whenComplete { _, error ->
                    if (error != null) {
                        logger.error("Outbox room publication failed", error)
                    }
                    release(1, room.rows)
                    roomFinished()
                }
        }
        return CompletableFuture.allOf(*futures.toTypedArray())
            .thenApply {
                futures.map(CompletableFuture<T>::join)
            }
    }

    override fun close() {
        close(Duration.ZERO)
    }

    fun close(
        timeout: Duration,
    ) {
        executor.shutdown()
        runCatching {
            if (!executor.awaitTermination(timeout.toNanos(), TimeUnit.NANOSECONDS)) {
                executor.shutdownNow()
            }
        }
            .onFailure { error ->
                executor.shutdownNow()
                if (error !is InterruptedException) {
                    throw error
                }
                Thread.currentThread().interrupt()
            }
    }

    private fun release(
        rooms: Int,
        rows: Int,
    ) {
        lock.withLock {
            freeRooms += rooms
            freeRows += rows
            released.signalAll()
        }
    }
}
