package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import com.andrewtinyakov.messenger.infrastructure.outbox.BucketSubscriptions
import com.andrewtinyakov.messenger.infrastructure.outbox.OutboxPublisherProperties
import com.andrewtinyakov.messenger.infrastructure.outbox.monitoring.OutboxClaimTrigger
import jakarta.annotation.PreDestroy
import org.slf4j.LoggerFactory
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.context.event.EventListener
import org.springframework.stereotype.Component
import java.time.Duration

@Component
class OutboxPublicationWorker(
    private val listenConnections: OutboxListenConnections,
    private val outboxPublicationService: OutboxPublicationService,
    private val properties: OutboxPublisherProperties,
    private val buckets: BucketSubscriptions? = null,
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val wakeup = OutboxWakeup()

    @Volatile
    private var state: OutboxWorkerState = OutboxWorkerState.Stopped

    private var publications: RoomPublications? = null

    private val running: Boolean
        get() = (state as? OutboxWorkerState.Running)?.thread === Thread.currentThread()

    @EventListener(ApplicationReadyEvent::class)
    @Synchronized
    fun start() {
        if (state != OutboxWorkerState.Stopped) {
            return
        }
        val thread = Thread.ofPlatform().name("outbox-publisher")
            .unstarted {
                try {
                    run()
                } finally {
                    synchronized(this) {
                        state = OutboxWorkerState.Stopped
                    }
                }
            }
        state = OutboxWorkerState.Running(thread)
        runCatching {
            thread.start()
        }
            .onFailure {
                state = OutboxWorkerState.Stopped
            }.getOrThrow()
    }

    @PreDestroy
    fun stop() {
        val (thread, active) = synchronized(this) {
            when (val current = state) {
                OutboxWorkerState.Stopped -> return

                is OutboxWorkerState.Running -> current.thread.also {
                    state = OutboxWorkerState.Stopping(it)
                }

                is OutboxWorkerState.Stopping -> current.thread
            } to publications
        }
        active?.stop()
        wakeup.signal()
        thread.join(properties.workerJoinTimeout)
        if (thread.isAlive) {
            thread.interrupt()
            thread.join(properties.workerJoinTimeout)
        }
    }

    private fun run() {
        val listener = OutboxWakeupListener(listenConnections, wakeup, properties)
        val publications = RoomPublications(properties, wakeup::signal)
        synchronized(this) {
            this.publications = publications
            if (!running) {
                publications.stop()
            }
        }
        if (buckets == null) {
            listener.start()
        } else {
            buckets.signal = wakeup::signal
        }
        try {
            claim(publications)
        } finally {
            if (buckets == null) {
                listener.stop()
            } else {
                buckets.signal = null
            }
            publications.close(properties.workerJoinTimeout)
            synchronized(this) {
                this.publications = null
            }
        }
    }

    private fun claim(
        publications: RoomPublications,
    ) {
        var next = NextClaim.STARTED
        while (running) {
            next = runCatching {
                val drained = publishWhileFilled(next, publications)
                if (running) {
                    awaitWakeup()
                } else {
                    drained
                }
            }
                .getOrElse { error ->
                    retryAfterFailure(error) ?: return
                }
        }
    }

    private fun publishWhileFilled(
        first: NextClaim,
        publications: RoomPublications,
    ): NextClaim {
        var next = first
        do {
            wakeup.clear()
            val filled = outboxPublicationService.publishBatch(next.trigger, next.idleWait, publications).filled
            next = NextClaim.CONTINUED
        } while (running && filled)
        return next
    }

    private fun awaitWakeup(): NextClaim {
        val started = System.nanoTime()
        val trigger = if (wakeup.await(properties.pollInterval)) {
            OutboxClaimTrigger.NOTIFIED
        } else {
            OutboxClaimTrigger.POLL
        }
        return NextClaim(trigger, Duration.ofNanos(System.nanoTime() - started))
    }

    private fun retryAfterFailure(
        error: Throwable,
    ): NextClaim? {
        if (error is InterruptedException) {
            Thread.currentThread().interrupt()
            return null
        }
        if (error !is Exception) {
            throw error
        }
        if (!running) {
            return null
        }
        logger.error("Outbox claim failed", error)
        val started = System.nanoTime()
        return runCatching {
            Thread.sleep(properties.pollInterval)
            NextClaim(OutboxClaimTrigger.RETRY, Duration.ofNanos(System.nanoTime() - started))
        }
            .getOrElse { retryError ->
                if (retryError !is InterruptedException) {
                    throw retryError
                }
                Thread.currentThread().interrupt()
                null
            }
    }
}
