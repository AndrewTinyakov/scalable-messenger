package com.andrewtinyakov.messenger.infrastructure.outbox.publication

data class RoomReservation(
    val rooms: Int,
    val rows: Int,
)
