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
        val sharesChat = DSL.exists(
            DSL.selectOne().from(subject)
                .join(viewer).on(viewer.CHAT_ID.eq(subject.CHAT_ID), viewer.USER_ID.eq(SESSIONS.USER_ID))
                .join(CHATS).on(CHATS.ID.eq(subject.CHAT_ID), CHATS.DELETED_AT.isNull)
                .where(subject.USER_ID.eq(USERS.ID)),
        )
        val visible = DSL.field(USERS.ID.eq(SESSIONS.USER_ID).or(sharesChat))
        val rows = db.select(USERS.ID, USERS.LAST_SEEN_AT, visible).from(SESSIONS)
            .leftJoin(USERS).on(USERS.ID.`in`(userIds.map(UserId::value)))
            .where(liveSession(sessionId, now))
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
        sessionId: SessionId,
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
        val roster = DSL.name("roster").fields("member_ids").asMaterialized(
            DSL.select(memberArray).from(SESSIONS)
                .join(CHAT_MEMBERS).on(CHAT_MEMBERS.USER_ID.eq(SESSIONS.USER_ID), CHAT_MEMBERS.CHAT_ID.eq(chatId.value))
                .join(CHATS).on(CHATS.ID.eq(CHAT_MEMBERS.CHAT_ID), CHATS.KIND.eq(ChatKind.GROUP), CHATS.DELETED_AT.isNull)
                .where(liveSession(sessionId, now)),
        )
        val memberIds = roster.field(0, memberArray.dataType)!!
        val boundedCount = DSL.cardinality(memberIds)
        val overflow = boundedCount.gt(limit)
        val exactCount = DSL.field(
            DSL.selectCount().from(CHAT_MEMBERS).where(CHAT_MEMBERS.CHAT_ID.eq(chatId.value)),
        )
        val count = DSL.`when`(overflow, exactCount).otherwise(boundedCount)
        val ids = DSL.`when`(overflow.not(), memberIds)
        return db.with(roster).select(count, ids).from(roster).fetchOne()?.toModel(count, ids)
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
    ): OnlineCountMembers = OnlineCountMembers(get(count)!!, get(ids)?.map(::UserId).orEmpty())
}
