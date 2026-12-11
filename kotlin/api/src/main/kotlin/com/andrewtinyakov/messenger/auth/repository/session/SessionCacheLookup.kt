package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId

internal data class SessionCacheLookup(
    val sessions: Map<SessionId, AuthenticatedSession>,
    val fillAuthorities: Map<SessionId, RedisAuthority>,
)
