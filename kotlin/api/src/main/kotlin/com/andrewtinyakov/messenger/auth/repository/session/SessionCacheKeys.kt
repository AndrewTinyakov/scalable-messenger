package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.SessionId

internal data class SessionCacheKeys(
    val entry: String,
    val fence: String,
) {
    val scriptKeys: List<String>
        get() = listOf(entry, fence)

    companion object {
        private const val NAMESPACE = "messenger:session-validation:v2"

        fun of(
            sessionId: SessionId,
        ): SessionCacheKeys {
            val entry = "$NAMESPACE:{${sessionId.value}}"
            return SessionCacheKeys(entry = entry, fence = "$entry:revoked")
        }
    }
}
