package com.andrewtinyakov.messenger.infrastructure.outbox.publication

import java.util.concurrent.CompletableFuture

internal class ClaimStart(
    val rows: Int,
    val filled: Boolean,
    val published: CompletableFuture<List<BatchPublication>>,
)
