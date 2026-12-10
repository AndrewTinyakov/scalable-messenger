package com.andrewtinyakov.messenger.auth.repository.session

import tools.jackson.databind.ObjectMapper

internal class CachedSessionCodec(
    private val mapper: ObjectMapper,
) {
    fun encode(
        entry: CachedSession,
    ): String = mapper.writeValueAsString(entry)

    fun decode(
        payload: String,
    ): CachedSession? = runCatching {
        mapper.readValue(payload, CachedSession::class.java)
    }.getOrNull()
}
