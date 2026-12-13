package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId

internal data class JoinedReads(
    val sessions: List<AuthenticatedSession>,
    val timedOut: List<SessionId>,
    val unshared: List<SessionId>,
)
