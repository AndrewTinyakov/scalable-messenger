package com.andrewtinyakov.messenger.ws.repository

import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.repository.directory.notHidden
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SESSIONS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import org.jooq.DSLContext
import org.springframework.stereotype.Repository
import java.time.OffsetDateTime

@Repository
class JooqChannelAuthorizationRepository(
    private val db: DSLContext,
) : ChannelAuthorizationRepository {
    override fun readableGroups(
        sessionId: SessionId,
        chatIds: List<ChatId>,
        now: OffsetDateTime,
    ): Set<ChatId>? {
        val viewer = CHAT_MEMBERS.`as`("viewer")
        val rows = db.select(CHATS.ID).from(SESSIONS)
            .leftJoin(viewer).on(viewer.USER_ID.eq(SESSIONS.USER_ID), viewer.CHAT_ID.`in`(chatIds.map(ChatId::value)))
            .leftJoin(CHATS).on(
                CHATS.ID.eq(viewer.CHAT_ID),
                CHATS.KIND.eq(ChatKind.GROUP),
                CHATS.DELETED_AT.isNull,
                notHidden(viewer),
            )
            .where(SESSIONS.TOKEN_HASH.eq(sessionId.value), SESSIONS.EXPIRES_AT.gt(now)).fetch()
        if (rows.isEmpty()) {
            return null
        }
        return rows.mapNotNull { row ->
            row.get(CHATS.ID)?.let(::ChatId)
        }.toSet()
    }
}
