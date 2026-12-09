package com.andrewtinyakov.messenger.infrastructure.outbox.publication

class RoomTask<T>(
    val rows: Int,
    val publish: () -> T,
)
