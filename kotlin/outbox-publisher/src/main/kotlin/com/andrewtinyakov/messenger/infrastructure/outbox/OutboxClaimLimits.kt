package com.andrewtinyakov.messenger.infrastructure.outbox

data class OutboxClaimLimits(
    val rooms: Int,
    val roomRows: Int,
    val rows: Int,
) {
    init {
        require(rooms > 0) {
            "Outbox claim room limit must be positive"
        }
        require(roomRows > 0) {
            "Outbox claim per-room row limit must be positive"
        }
        require(rows > 0) {
            "Outbox claim row limit must be positive"
        }
    }
}
