package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import java.time.Instant

internal data class SessionFill(
    val session: AuthenticatedSession,
    val authority: RedisAuthority,
    val deadline: Instant,
)
