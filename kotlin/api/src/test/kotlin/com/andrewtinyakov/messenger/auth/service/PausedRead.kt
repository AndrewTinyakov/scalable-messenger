package com.andrewtinyakov.messenger.auth.service

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

internal class PausedRead {
    val reached = CountDownLatch(1)
    val resume = CountDownLatch(1)

    fun hold() {
        reached.countDown()
        check(resume.await(10, TimeUnit.SECONDS))
    }
}
