package com.andrewtinyakov.messenger.infrastructure.outbox

data class BucketFence(
    val generation: Long,
    val expiresAtMs: Long,
)
