package com.andrewtinyakov.messenger.infrastructure.outbox.monitoring

class OutboxClaimTiming(
    private val started: Long = System.nanoTime(),
) {
    private var began = 0L
    private var executed = 0L
    private var finished = 0L

    val begin: Long
        get() = (
            if (began != 0L) {
                began
            } else {
                finished
            }
        ) - started

    val statements: Long
        get() = if (began == 0L) {
            0
        } else {
            (
                if (executed != 0L) {
                    executed
                } else {
                    finished
                }
            ) - began
        }

    val commit: Long
        get() = if (executed == 0L) {
            0
        } else {
            finished - executed
        }

    fun began() {
        began = System.nanoTime()
    }

    fun executed() {
        executed = System.nanoTime()
    }

    fun finished() {
        if (finished == 0L) {
            finished = System.nanoTime()
        }
    }
}
