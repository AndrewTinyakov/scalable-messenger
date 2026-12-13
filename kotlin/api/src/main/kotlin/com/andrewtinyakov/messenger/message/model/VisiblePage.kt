package com.andrewtinyakov.messenger.message.model

data class VisiblePage(
    val messages: List<ProtectedMessage>,
    val next: Long,
    val hasMore: Boolean,
    val after: Long,
    val through: Long,
)
