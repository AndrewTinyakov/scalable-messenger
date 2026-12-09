package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import java.time.Instant

internal data class CachedSession(
    val session: AuthenticatedSession,
    val validUntil: Instant,
)
