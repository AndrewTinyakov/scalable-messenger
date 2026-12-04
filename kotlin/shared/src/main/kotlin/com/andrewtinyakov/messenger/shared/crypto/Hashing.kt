package com.andrewtinyakov.messenger.shared.crypto

import java.security.MessageDigest

fun sha256(
    value: String,
): String =
    MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") {
            "%02x".format(it)
        }
