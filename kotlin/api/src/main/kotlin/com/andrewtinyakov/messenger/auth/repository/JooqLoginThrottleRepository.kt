package com.andrewtinyakov.messenger.auth.repository

import com.andrewtinyakov.messenger.auth.model.LoginThrottle
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.LOGIN_THROTTLES
import com.andrewtinyakov.messenger.infrastructure.database.generated.tables.records.LoginThrottlesRecord
import org.jooq.DSLContext
import org.jooq.impl.DSL.excluded
import org.springframework.stereotype.Repository
import java.time.OffsetDateTime

@Repository
class JooqLoginThrottleRepository(
    private val db: DSLContext,
) : LoginThrottleRepository {
    override fun lockThrottle(
        key: String,
        now: OffsetDateTime,
    ): LoginThrottle =
        db.insertInto(LOGIN_THROTTLES)
            .set(LOGIN_THROTTLES.THROTTLE_KEY, key)
            .set(LOGIN_THROTTLES.ATTEMPT_COUNT, 0)
            .set(LOGIN_THROTTLES.LAST_ATTEMPT_AT, now)
            .set(LOGIN_THROTTLES.BLOCKED_UNTIL, now)
            .onConflict(LOGIN_THROTTLES.THROTTLE_KEY)
            .doUpdate()
            .set(LOGIN_THROTTLES.THROTTLE_KEY, excluded(LOGIN_THROTTLES.THROTTLE_KEY))
            .returning()
            .fetchSingle().toModel()

    private fun LoginThrottlesRecord.toModel(): LoginThrottle = LoginThrottle(
        attemptCount = attemptCount!!,
        lastAttemptAt = lastAttemptAt!!,
        blockedUntil = blockedUntil!!,
    )

    override fun saveThrottle(
        key: String,
        throttle: LoginThrottle,
    ) {
        val updated = db.update(LOGIN_THROTTLES)
            .set(LOGIN_THROTTLES.ATTEMPT_COUNT, throttle.attemptCount)
            .set(LOGIN_THROTTLES.LAST_ATTEMPT_AT, throttle.lastAttemptAt)
            .set(LOGIN_THROTTLES.BLOCKED_UNTIL, throttle.blockedUntil)
            .where(LOGIN_THROTTLES.THROTTLE_KEY.eq(key))
            .execute()
        check(updated == 1)
    }

    override fun deleteThrottle(
        key: String,
    ) {
        db.deleteFrom(LOGIN_THROTTLES).where(LOGIN_THROTTLES.THROTTLE_KEY.eq(key)).execute()
    }

    override fun deleteStale(
        lastAttemptAtOrBefore: OffsetDateTime,
        now: OffsetDateTime,
        limit: Int,
    ): Int =
        db.deleteFrom(LOGIN_THROTTLES)
            .where(
                LOGIN_THROTTLES.THROTTLE_KEY.`in`(
                    db.select(LOGIN_THROTTLES.THROTTLE_KEY)
                        .from(LOGIN_THROTTLES)
                        .where(LOGIN_THROTTLES.LAST_ATTEMPT_AT.le(lastAttemptAtOrBefore), LOGIN_THROTTLES.BLOCKED_UNTIL.le(now))
                        .orderBy(LOGIN_THROTTLES.LAST_ATTEMPT_AT)
                        .limit(limit)
                        .forUpdate()
                        .skipLocked(),
                ),
            )
            .execute()
}
