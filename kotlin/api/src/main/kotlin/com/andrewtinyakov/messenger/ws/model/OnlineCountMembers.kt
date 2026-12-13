package com.andrewtinyakov.messenger.ws.model

import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.model.UserId

data class OnlineCountMembers(
    val memberCount: Int,
    val memberIds: List<UserId>,
    val authorizedSessions: List<SessionId>,
) {
    companion object {
        const val MAX_MEMBERS = 200
        const val MAX_SESSIONS = 32
    }
}
