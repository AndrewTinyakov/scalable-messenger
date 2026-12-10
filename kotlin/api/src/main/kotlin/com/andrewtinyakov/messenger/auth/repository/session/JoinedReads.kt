package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId

internal data class JoinedReads(
    val sessions: List<AuthenticatedSession>,
    val unanswered: List<SessionId>,
)
