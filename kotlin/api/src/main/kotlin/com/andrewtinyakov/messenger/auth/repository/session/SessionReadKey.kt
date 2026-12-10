package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.SessionId

internal data class SessionReadKey(
    val sessionId: SessionId,
    val authority: RedisAuthority,
)
