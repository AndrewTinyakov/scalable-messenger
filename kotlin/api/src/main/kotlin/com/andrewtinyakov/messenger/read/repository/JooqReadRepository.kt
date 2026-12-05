package com.andrewtinyakov.messenger.read.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_READ_NOTIFICATIONS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_READ_PROGRESS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_READ_RANGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.PENDING_READ_NOTIFICATIONS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.USERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import com.andrewtinyakov.messenger.infrastructure.database.generated.tables.records.ChatReadProgressRecord
import com.andrewtinyakov.messenger.infrastructure.database.postgresFunction
import com.andrewtinyakov.messenger.infrastructure.redis.RoomAddress
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.repository.visibleMessage
import com.andrewtinyakov.messenger.read.model.MessageReadTarget
import com.andrewtinyakov.messenger.read.model.MessageReader
import com.andrewtinyakov.messenger.read.model.ReadAdvance
import com.andrewtinyakov.messenger.read.model.ReadCleanup
import com.andrewtinyakov.messenger.read.model.ReadProgress
import com.andrewtinyakov.messenger.read.model.ReadSummary
import com.andrewtinyakov.messenger.shared.web.notFound
import org.jooq.DSLContext
import org.jooq.Field
import org.jooq.Record
import org.jooq.impl.DSL
import org.jooq.impl.SQLDataType.BOOLEAN
import org.jooq.impl.SQLDataType.INTEGER
import org.jooq.impl.SQLDataType.LOCALDATE
import org.jooq.impl.SQLDataType.LOCALDATETIME
import org.springframework.stereotype.Repository
import java.time.Clock
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit

private const val MAX_CREATION_DAY_LOOKUP_SPAN = 256L
private const val RANGE_EXPIRY_DAYS = MessageReadTarget.DETAILS_RETENTION_DAYS + 1
private const val NOTIFICATION_BUCKET_SECONDS = 2L
private const val NOTIFICATION_BUCKET_RETENTION_MINUTES = 2L
private const val NOTIFICATION_LOCK_NAMESPACE = 761291005
private const val CLEANUP_LOCK_KEY = 7612910046L

@Repository
class JooqReadRepository(
    private val db: DSLContext,
    private val clock: Clock,
) : ReadRepository {
    private fun member(
        chatId: ChatId,
        userId: UserId,
    ) = DSL.exists(
        DSL.selectOne().from(CHAT_MEMBERS).join(CHATS).on(CHATS.ID.eq(CHAT_MEMBERS.CHAT_ID))
            .where(CHAT_MEMBERS.CHAT_ID.eq(chatId.value), CHAT_MEMBERS.USER_ID.eq(userId.value), CHATS.DELETED_AT.isNull),
    )

    override fun requireMember(
        chatId: ChatId,
        userId: UserId,
    ): Long =
        db.select(CHATS.NEXT_SEQUENCE).from(CHATS).join(CHAT_MEMBERS).on(CHAT_MEMBERS.CHAT_ID.eq(CHATS.ID))
            .where(CHATS.ID.eq(chatId.value), CHAT_MEMBERS.USER_ID.eq(userId.value), CHATS.DELETED_AT.isNull)
            .forKeyShare().of(CHAT_MEMBERS).fetchOne(CHATS.NEXT_SEQUENCE)?.minus(1) ?: notFound()

    override fun advance(
        chatId: ChatId,
        userId: UserId,
        sequence: Long,
    ): ReadAdvance {
        db.insertInto(CHAT_READ_PROGRESS).set(CHAT_READ_PROGRESS.CHAT_ID, chatId.value)
            .set(CHAT_READ_PROGRESS.USER_ID, userId.value)
            .onConflict(CHAT_READ_PROGRESS.CHAT_ID, CHAT_READ_PROGRESS.USER_ID).doNothing().execute()
        val previous = db.selectFrom(CHAT_READ_PROGRESS).where(
            CHAT_READ_PROGRESS.CHAT_ID.eq(chatId.value),
            CHAT_READ_PROGRESS.USER_ID.eq(userId.value),
            member(chatId, userId),
        ).forUpdate().fetchOne()?.toModel() ?: notFound()
        if (sequence <= previous.throughSequence) {
            return ReadAdvance(previous, false)
        }
        val lockedAt = OffsetDateTime.now(clock).truncatedTo(ChronoUnit.MICROS)
        val acceptedAt = previous.readAt?.takeIf {
            it.isAfter(lockedAt)
        } ?: lockedAt
        val updated = db.update(CHAT_READ_PROGRESS).set(CHAT_READ_PROGRESS.THROUGH_SEQUENCE, sequence)
            .set(CHAT_READ_PROGRESS.READ_AT, acceptedAt)
            .where(CHAT_READ_PROGRESS.CHAT_ID.eq(chatId.value), CHAT_READ_PROGRESS.USER_ID.eq(userId.value), member(chatId, userId))
            .execute()
        if (updated != 1) {
            notFound()
        }
        val days = creationDays(chatId, previous.throughSequence, sequence, acceptedAt)
        val inserts = days.map { day ->
            db.insertInto(CHAT_READ_RANGES).set(CHAT_READ_RANGES.CHAT_ID, chatId.value)
                .set(CHAT_READ_RANGES.USER_ID, userId.value).set(CHAT_READ_RANGES.CREATION_DAY, day)
                .set(CHAT_READ_RANGES.AFTER_SEQUENCE, previous.throughSequence)
                .set(CHAT_READ_RANGES.THROUGH_SEQUENCE, sequence).set(CHAT_READ_RANGES.READ_AT, acceptedAt)
                .set(CHAT_READ_RANGES.EXPIRES_AT, day.plusDays(RANGE_EXPIRY_DAYS).atStartOfDay().atOffset(ZoneOffset.UTC))
        }
        if (inserts.isNotEmpty()) {
            check(
                db.batch(inserts).execute()
                    .all {
                        it == 1
                    },
            )
        }
        db.insertInto(PENDING_READ_NOTIFICATIONS)
            .set(PENDING_READ_NOTIFICATIONS.CHAT_ID, chatId.value)
            .set(PENDING_READ_NOTIFICATIONS.USER_ID, userId.value)
            .onConflict(PENDING_READ_NOTIFICATIONS.CHAT_ID, PENDING_READ_NOTIFICATIONS.USER_ID)
            .doUpdate().set(PENDING_READ_NOTIFICATIONS.USER_ID, userId.value).execute()
        return ReadAdvance(ReadProgress(sequence, acceptedAt), true, inserts.size)
    }

    private fun creationDays(
        chatId: ChatId,
        after: Long,
        through: Long,
        acceptedAt: OffsetDateTime,
    ): List<LocalDate> {
        if (through - after > MAX_CREATION_DAY_LOOKUP_SPAN) {
            val today = acceptedAt.withOffsetSameInstant(ZoneOffset.UTC).toLocalDate()
            return (0L..MessageReadTarget.DETAILS_RETENTION_DAYS).map(today::minusDays)
        }
        val utcCreatedAt = postgresFunction("timezone", LOCALDATETIME, DSL.inline("UTC"), MESSAGES.CREATED_AT)
        val day = DSL.cast(utcCreatedAt, LOCALDATE)
        return db.selectDistinct(day).from(MESSAGES).where(
            MESSAGES.CHAT_ID.eq(chatId.value),
            MESSAGES.SEQUENCE.gt(after),
            MESSAGES.SEQUENCE.le(through),
            MESSAGES.CREATED_AT.gt(acceptedAt.minusDays(MessageReadTarget.DETAILS_RETENTION_DAYS)),
            MESSAGES.CREATED_AT.le(acceptedAt),
        ).fetch(day).filterNotNull()
    }

    override fun summary(
        chatId: ChatId,
        userId: UserId,
    ): ReadSummary? {
        val own = DSL.select(CHAT_READ_PROGRESS.THROUGH_SEQUENCE).from(CHAT_READ_PROGRESS)
            .where(CHAT_READ_PROGRESS.CHAT_ID.eq(chatId.value), CHAT_READ_PROGRESS.USER_ID.eq(userId.value))
        val other = DSL.select(CHAT_READ_PROGRESS.THROUGH_SEQUENCE).from(CHAT_READ_PROGRESS)
            .where(
                CHAT_READ_PROGRESS.CHAT_ID.eq(chatId.value),
                CHAT_READ_PROGRESS.USER_ID.ne(userId.value),
                CHAT_READ_PROGRESS.ACTIVE_MEMBERSHIP.isTrue,
            ).orderBy(CHAT_READ_PROGRESS.THROUGH_SEQUENCE.desc()).limit(1)
        val ownReadThrough = DSL.coalesce(own.asField<Long>(), DSL.inline(0L))
        val otherReadThrough = DSL.coalesce(other.asField<Long>(), DSL.inline(0L))
        return db.select(ownReadThrough, otherReadThrough)
            .where(member(chatId, userId))
            .fetchOne()?.toModel(ownReadThrough, otherReadThrough)
    }

    override fun messageTarget(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId,
    ): MessageReadTarget? =
        db.select(MESSAGES.SEQUENCE, MESSAGES.CREATED_AT, MESSAGES.DELETED_AT).from(MESSAGES).where(
            MESSAGES.CHAT_ID.eq(chatId.value),
            MESSAGES.ID.eq(messageId.value),
            MESSAGES.SENDER_ID.eq(userId.value),
            visibleMessage(chatId, userId, MESSAGES.SEQUENCE),
        )
            .fetchOne()?.toModel()

    override fun readers(
        chatId: ChatId,
        userId: UserId,
        sequence: Long,
        creationDay: LocalDate,
        afterUserId: UserId?,
        limit: Int,
    ): List<MessageReader> {
        val interval = DSL.lateral(
            DSL.select(CHAT_READ_RANGES.AFTER_SEQUENCE, CHAT_READ_RANGES.READ_AT).from(CHAT_READ_RANGES)
                .where(
                    CHAT_READ_RANGES.CHAT_ID.eq(CHAT_READ_PROGRESS.CHAT_ID),
                    CHAT_READ_RANGES.USER_ID.eq(CHAT_READ_PROGRESS.USER_ID),
                    CHAT_READ_RANGES.CREATION_DAY.eq(creationDay),
                    CHAT_READ_RANGES.THROUGH_SEQUENCE.ge(sequence),
                )
                .orderBy(CHAT_READ_RANGES.THROUGH_SEQUENCE).limit(1),
        ).`as`("read_interval")
        val readAt = interval.field(CHAT_READ_RANGES.READ_AT)!!
        return db.select(CHAT_READ_PROGRESS.USER_ID, USERS.USERNAME, readAt)
            .from(CHAT_READ_PROGRESS).join(USERS).on(USERS.ID.eq(CHAT_READ_PROGRESS.USER_ID))
            .join(
                CHAT_MEMBERS,
            ).on(CHAT_MEMBERS.CHAT_ID.eq(CHAT_READ_PROGRESS.CHAT_ID), CHAT_MEMBERS.USER_ID.eq(CHAT_READ_PROGRESS.USER_ID))
            .join(interval).on(interval.field(CHAT_READ_RANGES.AFTER_SEQUENCE)!!.lt(sequence)).where(
                CHAT_READ_PROGRESS.CHAT_ID.eq(chatId.value),
                CHAT_READ_PROGRESS.USER_ID.ne(userId.value),
                CHAT_READ_PROGRESS.THROUGH_SEQUENCE.ge(sequence),
                member(chatId, userId),
                afterUserId?.let {
                    CHAT_READ_PROGRESS.USER_ID.gt(it.value)
                } ?: DSL.trueCondition(),
            ).orderBy(CHAT_READ_PROGRESS.USER_ID).limit(limit)
            .fetch {
                it.toModel(readAt)
            }
    }

    override fun notificationRooms(
        chatId: ChatId,
        now: OffsetDateTime,
    ): List<String> {
        val chatHash = postgresFunction("hashtext", INTEGER, DSL.`val`(chatId.value))
        val lock = postgresFunction("pg_try_advisory_xact_lock", BOOLEAN, DSL.`val`(NOTIFICATION_LOCK_NAMESPACE), chatHash)
        val inserted = db.insertInto(
            CHAT_READ_NOTIFICATIONS,
            CHAT_READ_NOTIFICATIONS.CHAT_ID,
            CHAT_READ_NOTIFICATIONS.BUCKET,
            CHAT_READ_NOTIFICATIONS.EXPIRES_AT,
        ).select(
            DSL.select(
                DSL.`val`(chatId.value),
                DSL.`val`(notificationBucket(now)),
                DSL.`val`(now.plusMinutes(NOTIFICATION_BUCKET_RETENTION_MINUTES)),
            ).where(lock.isTrue),
        ).onConflictDoNothing().execute()
        if (inserted == 0) {
            return emptyList()
        }
        val kind = db.select(CHATS.KIND).from(CHATS).where(CHATS.ID.eq(chatId.value), CHATS.DELETED_AT.isNull).fetchOne(CHATS.KIND)
        if (kind == ChatKind.GROUP) {
            return listOf(RoomAddress.group(chatId))
        }
        if (kind == null) {
            return emptyList()
        }
        return db.select(CHAT_MEMBERS.USER_ID).from(CHAT_MEMBERS).where(CHAT_MEMBERS.CHAT_ID.eq(chatId.value)).limit(2)
            .fetch(CHAT_MEMBERS.USER_ID)
            .map {
                RoomAddress.user(UserId(it!!))
            }
    }

    override fun completeNotification(
        chatId: ChatId,
        userId: UserId,
    ) {
        db.deleteFrom(PENDING_READ_NOTIFICATIONS).where(
            PENDING_READ_NOTIFICATIONS.CHAT_ID.eq(chatId.value),
            PENDING_READ_NOTIFICATIONS.USER_ID.eq(userId.value),
        ).execute()
    }

    override fun pendingNotifications(
        now: OffsetDateTime,
        limit: Int,
    ): Map<ChatId, List<String>> {
        require(limit in 1..1000)
        val pending = db.selectFrom(PENDING_READ_NOTIFICATIONS)
            .where(
                DSL.notExists(
                    DSL.selectOne().from(CHAT_READ_NOTIFICATIONS).where(
                        CHAT_READ_NOTIFICATIONS.CHAT_ID.eq(PENDING_READ_NOTIFICATIONS.CHAT_ID),
                        CHAT_READ_NOTIFICATIONS.BUCKET.eq(notificationBucket(now)),
                    ),
                ),
            )
            .orderBy(PENDING_READ_NOTIFICATIONS.CHAT_ID, PENDING_READ_NOTIFICATIONS.USER_ID)
            .limit(limit).forUpdate().skipLocked().fetch()
        return pending.groupBy {
            ChatId(it.chatId!!)
        }
            .mapNotNull { (chatId, rows) ->
                val rooms = notificationRooms(chatId, now)
                val deleted = !db.fetchExists(
                    db.selectOne().from(CHATS).where(CHATS.ID.eq(chatId.value), CHATS.DELETED_AT.isNull),
                )
                if (rooms.isEmpty() && !deleted) {
                    return@mapNotNull null
                }
                db.deleteFrom(PENDING_READ_NOTIFICATIONS).where(
                    PENDING_READ_NOTIFICATIONS.CHAT_ID.eq(chatId.value),
                    PENDING_READ_NOTIFICATIONS.USER_ID.`in`(
                        rows.map {
                            it.userId!!
                        },
                    ),
                ).execute()
                chatId to rooms
            }.toMap()
    }

    override fun cleanup(
        now: OffsetDateTime,
        limit: Int,
    ): ReadCleanup? {
        require(limit in 1..1000)
        if (!tryCleanupLock()) {
            return null
        }
        val deletedRanges = deleteExpiredRanges(now, limit)
        val deletedNotifications = deleteExpiredNotifications(now, limit)
        val backlog = expiredRangeBacklog(now)
        return ReadCleanup(deletedRanges, deletedNotifications, backlog.size, backlog.firstOrNull())
    }

    private fun tryCleanupLock(): Boolean =
        db.fetchValue(postgresFunction("pg_try_advisory_xact_lock", BOOLEAN, DSL.`val`(CLEANUP_LOCK_KEY))) == true

    private fun notificationBucket(
        now: OffsetDateTime,
    ): Long = now.toEpochSecond() / NOTIFICATION_BUCKET_SECONDS

    private fun deleteExpiredRanges(
        now: OffsetDateTime,
        limit: Int,
    ): Int {
        val ranges = db.select(
            CHAT_READ_RANGES.CHAT_ID,
            CHAT_READ_RANGES.USER_ID,
            CHAT_READ_RANGES.CREATION_DAY,
            CHAT_READ_RANGES.THROUGH_SEQUENCE,
        )
            .from(CHAT_READ_RANGES).where(CHAT_READ_RANGES.EXPIRES_AT.le(now))
            .orderBy(
                CHAT_READ_RANGES.EXPIRES_AT,
                CHAT_READ_RANGES.CHAT_ID,
                CHAT_READ_RANGES.USER_ID,
                CHAT_READ_RANGES.CREATION_DAY,
                CHAT_READ_RANGES.THROUGH_SEQUENCE,
            )
            .limit(limit).forUpdate().skipLocked().fetch()
        if (ranges.isEmpty()) {
            return 0
        }
        return db.deleteFrom(CHAT_READ_RANGES).where(
            DSL.row(
                CHAT_READ_RANGES.CHAT_ID,
                CHAT_READ_RANGES.USER_ID,
                CHAT_READ_RANGES.CREATION_DAY,
                CHAT_READ_RANGES.THROUGH_SEQUENCE,
            ).`in`(ranges),
        ).execute()
    }

    private fun deleteExpiredNotifications(
        now: OffsetDateTime,
        limit: Int,
    ): Int {
        val notifications = db.select(CHAT_READ_NOTIFICATIONS.CHAT_ID, CHAT_READ_NOTIFICATIONS.BUCKET)
            .from(CHAT_READ_NOTIFICATIONS).where(CHAT_READ_NOTIFICATIONS.EXPIRES_AT.le(now))
            .orderBy(CHAT_READ_NOTIFICATIONS.EXPIRES_AT, CHAT_READ_NOTIFICATIONS.CHAT_ID, CHAT_READ_NOTIFICATIONS.BUCKET)
            .limit(limit).forUpdate().skipLocked().fetch()
        if (notifications.isEmpty()) {
            return 0
        }
        return db.deleteFrom(CHAT_READ_NOTIFICATIONS).where(
            DSL.row(CHAT_READ_NOTIFICATIONS.CHAT_ID, CHAT_READ_NOTIFICATIONS.BUCKET).`in`(notifications),
        ).execute()
    }

    private fun expiredRangeBacklog(
        now: OffsetDateTime,
    ): List<OffsetDateTime> =
        db.select(CHAT_READ_RANGES.EXPIRES_AT).from(CHAT_READ_RANGES).where(CHAT_READ_RANGES.EXPIRES_AT.le(now))
            .orderBy(CHAT_READ_RANGES.EXPIRES_AT).limit(ReadCleanup.BACKLOG_SAMPLE_CAP + 1).fetch(CHAT_READ_RANGES.EXPIRES_AT)

    private fun ChatReadProgressRecord.toModel(): ReadProgress = ReadProgress(throughSequence!!, readAt)

    private fun Record.toModel(
        ownReadThrough: Field<Long>,
        otherReadThrough: Field<Long>,
    ): ReadSummary = ReadSummary(get(ownReadThrough), get(otherReadThrough))

    private fun Record.toModel(): MessageReadTarget =
        MessageReadTarget(get(MESSAGES.SEQUENCE)!!, get(MESSAGES.CREATED_AT)!!, get(MESSAGES.DELETED_AT) != null)

    private fun Record.toModel(
        readAt: Field<OffsetDateTime>,
    ): MessageReader = MessageReader(UserId(get(CHAT_READ_PROGRESS.USER_ID)!!), get(USERS.USERNAME)!!, get(readAt)!!)
}
