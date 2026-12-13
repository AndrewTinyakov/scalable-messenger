package com.andrewtinyakov.messenger.infrastructure.outbox.publication

class RoomTask<T>(
    val rows: Int,
    val ordered: Boolean,
    val publish: () -> T,
)
