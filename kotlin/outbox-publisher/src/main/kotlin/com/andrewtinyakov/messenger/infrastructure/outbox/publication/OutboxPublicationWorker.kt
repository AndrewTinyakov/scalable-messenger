package com.andrewtinyakov.messenger.infrastructure.outbox.publication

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
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val wakeup = OutboxWakeup()

    @Volatile
    private var state: OutboxWorkerState = OutboxWorkerState.Stopped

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
        val thread = synchronized(this) {
            when (val current = state) {
                OutboxWorkerState.Stopped -> return

                is OutboxWorkerState.Running -> current.thread.also {
                    state = OutboxWorkerState.Stopping(it)
                }

                is OutboxWorkerState.Stopping -> current.thread
            }
        }
        wakeup.signal()
        thread.join(properties.workerJoinTimeout)
        if (thread.isAlive) {
            thread.interrupt()
            thread.join(properties.workerJoinTimeout)
        }
    }

    private fun run() {
        val listener = OutboxWakeupListener(listenConnections, wakeup, properties)
        listener.start()
        try {
            claim()
        } finally {
            listener.stop()
        }
    }

    private fun claim() {
        var trigger = OutboxClaimTrigger.STARTED
        var idleWait = Duration.ZERO
        while (running) {
            runCatching {
                var published: Int
                do {
                    wakeup.clear()
                    published = outboxPublicationService.publishBatch(trigger, idleWait)
                    trigger = OutboxClaimTrigger.CONTINUED
                    idleWait = Duration.ZERO
                } while (running && published > 0)
                if (running) {
                    val started = System.nanoTime()
                    trigger = if (wakeup.await(properties.pollInterval)) {
                        OutboxClaimTrigger.NOTIFIED
                    } else {
                        OutboxClaimTrigger.POLL
                    }
                    idleWait = Duration.ofNanos(System.nanoTime() - started)
                }
            }
                .onFailure { error ->
                    if (error is InterruptedException) {
                        Thread.currentThread().interrupt()
                        return
                    }
                    if (error !is Exception) {
                        throw error
                    }
                    if (!running) {
                        return
                    }
                    logger.error("Outbox claim failed", error)
                    runCatching {
                        val started = System.nanoTime()
                        Thread.sleep(properties.pollInterval)
                        idleWait = Duration.ofNanos(System.nanoTime() - started)
                        trigger = OutboxClaimTrigger.RETRY
                    }
                        .onFailure { retryError ->
                            if (retryError !is InterruptedException) {
                                throw retryError
                            }
                            Thread.currentThread().interrupt()
                            return
                        }
                }
        }
    }
}
