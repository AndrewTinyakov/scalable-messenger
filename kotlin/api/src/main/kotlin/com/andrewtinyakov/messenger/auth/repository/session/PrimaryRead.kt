package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession

internal data class PrimaryRead(
    val sessions: List<AuthenticatedSession>,
    val shareable: Boolean,
)
