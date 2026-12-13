package com.andrewtinyakov.messenger.message.service

internal data class ProtectionCall(
    val kind: String,
    val subject: String,
    val inTransaction: Boolean,
)
