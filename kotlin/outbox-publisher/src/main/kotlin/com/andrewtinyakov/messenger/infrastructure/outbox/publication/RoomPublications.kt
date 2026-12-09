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
    private val refill = minOf(properties.refillRooms, rowCapacity, maxOf(1, roomCapacity / 2))
    private val lock = ReentrantLock()
    private val released = lock.newCondition()
    private var freeRooms = roomCapacity
    private var freeRows = rowCapacity
    private var backlogged = false
    private var stopped = false
    private val executor: ExecutorService = Executors.newThreadPerTaskExecutor(
        Thread.ofVirtual().name("outbox-publication").factory(),
    )

    fun reserve(): RoomReservation? = lock.withLock {
        val wanted = if (backlogged) {
            refill
        } else {
            1
        }
        while (!stopped && (freeRooms < wanted || freeRows < wanted)) {
            released.await()
        }
        if (stopped) {
            return null
        }
        val rooms = minOf(freeRooms, freeRows)
        RoomReservation(rooms = rooms, rows = freeRows)
            .also {
                freeRooms -= rooms
                freeRows = 0
            }
    }

    fun claimed(
        reservation: RoomReservation,
        heads: Int,
    ) {
        lock.withLock {
            backlogged = heads >= reservation.rooms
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
            runCatching {
                CompletableFuture.supplyAsync({ room.publish() }, executor)
            }
                .getOrElse { error ->
                    CompletableFuture.failedFuture(error)
                }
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

    fun stop() {
        lock.withLock {
            stopped = true
            released.signalAll()
        }
    }

    override fun close() {
        close(Duration.ZERO)
    }

    fun close(
        grace: Duration,
    ) {
        stop()
        executor.shutdown()
        var interrupted = false
        var forced = false
        val deadline = System.nanoTime() + grace.toNanos()
        while (!executor.isTerminated) {
            runCatching {
                if (forced) {
                    executor.awaitTermination(1, TimeUnit.SECONDS)
                } else {
                    val remaining = deadline - System.nanoTime()
                    if (remaining <= 0 || !executor.awaitTermination(remaining, TimeUnit.NANOSECONDS)) {
                        executor.shutdownNow()
                        forced = true
                    }
                }
            }
                .onFailure { error ->
                    if (error !is InterruptedException) {
                        throw error
                    }
                    interrupted = true
                    executor.shutdownNow()
                    forced = true
                }
        }
        if (interrupted) {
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
