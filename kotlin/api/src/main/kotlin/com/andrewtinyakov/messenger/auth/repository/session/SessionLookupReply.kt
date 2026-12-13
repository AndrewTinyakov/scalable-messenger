package com.andrewtinyakov.messenger.auth.repository.session

internal sealed interface SessionLookupReply {
    data object Refused : SessionLookupReply

    data class Miss(
        val authority: RedisAuthority,
    ) : SessionLookupReply

    data class Found(
        val authority: RedisAuthority,
        val payload: String,
    ) : SessionLookupReply
}
