package com.andrewtinyakov.messenger.infrastructure.outbox.scheduling

import com.andrewtinyakov.messenger.infrastructure.outbox.BucketOwnership
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Component

@Component
@ConditionalOnProperty("messenger.buckets.enabled")
class BucketScheduler(
    private val ownership: BucketOwnership,
) {
    @Scheduled(fixedDelayString = $$"${messenger.buckets.refresh}")
    fun refresh() = ownership.refresh()
}
