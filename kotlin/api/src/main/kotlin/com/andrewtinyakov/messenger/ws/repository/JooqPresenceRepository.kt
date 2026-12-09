package com.andrewtinyakov.messenger.ws.repository

import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SESSIONS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.USERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import com.andrewtinyakov.messenger.ws.model.LastSeen
import com.andrewtinyakov.messenger.ws.model.OnlineCountMembers
import com.andrewtinyakov.messenger.ws.model.PresenceLevel
import com.andrewtinyakov.messenger.ws.model.PresenceVisibility
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.impl.DSL
import org.springframework.stereotype.Repository
import java.time.OffsetDateTime

@Repository
class JooqPresenceRepository(
    private val db: DSLContext,
) : PresenceRepository {
    override fun presenceVisibility(
        sessionId: SessionId,
        userIds: List<UserId>,
        now: OffsetDateTime,
    ): List<PresenceVisibility>? {
        val viewer = CHAT_MEMBERS.`as`("viewer")
        val subject = CHAT_MEMBERS.`as`("subject")
        val session = DSL.name("live_session").fields("user_id").asMaterialized(
            DSL.select(SESSIONS.USER_ID).from(SESSIONS).where(liveSession(sessionId, now)),
        )
        val sessionUser = session.field(0, SESSIONS.USER_ID.dataType)!!
        val viewerChats = DSL.name("viewer_chats").fields("chat_id").asMaterialized(
            DSL.select(viewer.CHAT_ID).from(session)
                .join(viewer).on(viewer.USER_ID.eq(sessionUser))
                .join(CHATS).on(CHATS.ID.eq(viewer.CHAT_ID), CHATS.DELETED_AT.isNull),
        )
        val viewerChat = viewerChats.field(0, CHAT_MEMBERS.CHAT_ID.dataType)!!
        val requested = DSL.unnest(userIds.map(UserId::value).toTypedArray()).`as`("requested", "user_id")
        val requestedUser = requested.field(0, USERS.ID.dataType)!!
        val sharing = DSL.name("sharing").fields("user_id").asMaterialized(
            DSL.selectDistinct(subject.USER_ID).from(requested)
                .join(subject).on(subject.USER_ID.eq(requestedUser))
                .join(viewerChats).on(viewerChat.eq(subject.CHAT_ID)),
        )
        val sharingUser = sharing.field(0, USERS.ID.dataType)!!
        val visible = DSL.field(USERS.ID.eq(sessionUser).or(sharingUser.isNotNull))
        val rows = db.with(session, viewerChats, sharing)
            .select(USERS.ID, USERS.LAST_SEEN_AT, visible)
            .from(session)
            .leftJoin(USERS).on(USERS.ID.`in`(userIds.map(UserId::value)))
            .leftJoin(sharing).on(sharingUser.eq(USERS.ID))
            .fetch()
        if (rows.isEmpty()) {
            return null
        }
        val subjects = rows.associateBy {
            it.get(USERS.ID)
        }
        return userIds.map { userId ->
            val row = subjects[userId.value]
            row?.toModel(userId, visible) ?: PresenceVisibility(userId, PresenceLevel.NONE, null)
        }
    }

    override fun onlineCountMembers(
        sessionIds: List<SessionId>,
        chatId: ChatId,
        limit: Int,
        now: OffsetDateTime,
    ): OnlineCountMembers? {
        val member = CHAT_MEMBERS.`as`("member")
        val boundedMembers = DSL.select(member.USER_ID).from(member)
            .where(member.CHAT_ID.eq(CHATS.ID))
            .orderBy(member.USER_ID)
            .limit(limit + 1)
        val memberArray = DSL.array(boundedMembers)
        val authorized = DSL.name("authorized_sessions").fields("session_id").asMaterialized(
            DSL.select(SESSIONS.TOKEN_HASH).from(SESSIONS)
                .join(CHAT_MEMBERS).on(CHAT_MEMBERS.USER_ID.eq(SESSIONS.USER_ID), CHAT_MEMBERS.CHAT_ID.eq(chatId.value))
                .where(SESSIONS.TOKEN_HASH.`in`(sessionIds.map(SessionId::value)), SESSIONS.EXPIRES_AT.gt(now)),
        )
        val authorizedSession = authorized.field(0, SESSIONS.TOKEN_HASH.dataType)!!
        val sessionArray = DSL.array(DSL.select(authorizedSession).from(authorized))
        val roster = DSL.name("roster").fields("member_ids", "session_ids").asMaterialized(
            DSL.select(memberArray, sessionArray).from(CHATS)
                .where(CHATS.ID.eq(chatId.value), CHATS.KIND.eq(ChatKind.GROUP), CHATS.DELETED_AT.isNull)
                .andExists(DSL.selectOne().from(authorized)),
        )
        val memberIds = roster.field(0, memberArray.dataType)!!
        val authorizedSessions = roster.field(1, sessionArray.dataType)!!
        val boundedCount = DSL.cardinality(memberIds)
        val overflow = boundedCount.gt(limit)
        val exactCount = DSL.field(
            DSL.selectCount().from(CHAT_MEMBERS).where(CHAT_MEMBERS.CHAT_ID.eq(chatId.value)),
        )
        val count = DSL.`when`(overflow, exactCount).otherwise(boundedCount)
        val ids = DSL.`when`(overflow.not(), memberIds)
        return db.with(authorized, roster).select(count, ids, authorizedSessions).from(roster)
            .fetchOne()?.toModel(count, ids, authorizedSessions)
    }

    override fun recordLastSeen(
        entries: List<LastSeen>,
    ) {
        if (entries.isEmpty()) {
            return
        }
        val latest = entries.groupBy {
            it.userId
        }
            .map { (userId, seen) ->
                userId to seen.maxOf {
                    it.seenAt
                }
            }
        val values = DSL.values(
            *latest.map { (userId, seenAt) ->
                DSL.row(userId.value, seenAt)
            }.toTypedArray(),
        )
            .`as`("seen", "user_id", "seen_at")
        val seenUser = values.field(0, USERS.ID.dataType)!!
        val seenAt = values.field(1, USERS.LAST_SEEN_AT.dataType)!!
        val locked = DSL.name("locked").fields("id").asMaterialized(
            DSL.select(USERS.ID).from(USERS)
                .where(
                    USERS.ID.`in`(
                        latest.map { (userId) ->
                            userId.value
                        },
                    ),
                )
                .orderBy(USERS.ID)
                .forNoKeyUpdate(),
        )
        db.with(locked)
            .update(USERS)
            .set(USERS.LAST_SEEN_AT, DSL.greatest(USERS.LAST_SEEN_AT, seenAt))
            .from(values)
            .where(USERS.ID.eq(seenUser), USERS.ID.`in`(DSL.select(locked.field(0, USERS.ID.dataType)).from(locked)))
            .execute()
    }

    private fun liveSession(
        sessionId: SessionId,
        now: OffsetDateTime,
    ) =
        SESSIONS.TOKEN_HASH.eq(sessionId.value).and(SESSIONS.EXPIRES_AT.gt(now))

    private fun Record.toModel(
        userId: UserId,
        visible: Field<Boolean>,
    ): PresenceVisibility = if (get(visible) == true) {
        PresenceVisibility(userId, PresenceLevel.FULL, get(USERS.LAST_SEEN_AT))
    } else {
        PresenceVisibility(userId, PresenceLevel.NONE, null)
    }

    private fun Record.toModel(
        count: Field<Int>,
        ids: Field<Array<String>>,
        sessions: Field<Array<String>>,
    ): OnlineCountMembers = OnlineCountMembers(get(count)!!, get(ids)?.map(::UserId).orEmpty(), get(sessions)!!.map(::SessionId))
}
