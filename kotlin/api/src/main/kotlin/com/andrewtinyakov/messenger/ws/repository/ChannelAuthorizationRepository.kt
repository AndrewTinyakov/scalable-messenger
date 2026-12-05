package com.andrewtinyakov.messenger.ws.repository

import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.chat.model.ChatId
import java.time.OffsetDateTime

interface ChannelAuthorizationRepository {
    fun readableGroups(
        sessionId: SessionId,
        chatIds: List<ChatId>,
        now: OffsetDateTime,
    ): Set<ChatId>?
}
