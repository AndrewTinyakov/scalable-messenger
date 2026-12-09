package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.config.SESSION_CLOCK_SKEW_ALLOWANCE
import com.andrewtinyakov.messenger.auth.config.SessionCacheProperties
import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import org.slf4j.LoggerFactory
import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.data.redis.core.script.RedisScript
import org.springframework.stereotype.Component
import reactor.core.publisher.Flux
import reactor.core.publisher.Mono
import reactor.core.scheduler.Schedulers
import tools.jackson.databind.ObjectMapper
import java.time.Clock
import java.time.Instant

private val fillScript = RedisScript.of(
    """
    local now = redis.call('TIME')
    local millis = now[1] * 1000 + math.floor(now[2] / 1000)
    if tonumber(ARGV[1]) <= millis then return 0 end
    if redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[1], 'NX') then return 1 end
    return 0
    """.trimIndent(),
    Long::class.javaObjectType,
)

@Component
class SessionCache(
    private val redis: ReactiveStringRedisTemplate,
    private val mapper: ObjectMapper,
    private val properties: SessionCacheProperties,
    private val clock: Clock,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    fun find(
        sessionIds: Collection<SessionId>,
    ): Map<SessionId, AuthenticatedSession>? {
        if (properties.ttl.isZero) {
            return null
        }
        val entries = redisOperation(
            Flux.fromIterable(sessionIds)
                .flatMap { sessionId ->
                    redis.opsForValue().get(key(sessionId))
                        .map {
                            sessionId to it
                        }
                }
                .collectMap({ it.first }, { it.second }),
        ) ?: return null
        val now = clock.instant()
        return entries.mapNotNull { (sessionId, json) ->
            val entry = runCatching {
                mapper.readValue(json, CachedSession::class.java)
            }.getOrNull()
            entry?.session?.takeIf {
                it.sessionId == sessionId && entry.validUntil > now && it.expiresAt > now
            }
                ?.let {
                    sessionId to it
                }
        }.toMap()
    }

    fun fill(
        sessions: Collection<AuthenticatedSession>,
        readStartedAt: Instant,
    ) {
        val now = clock.instant()
        val maxDeadline = readStartedAt.plus(properties.ttl)
        if (properties.ttl.isZero || maxDeadline <= now || sessions.isEmpty()) {
            return
        }
        redisOperation(
            Flux.fromIterable(sessions)
                .flatMap { session ->
                    val deadline = minOf(maxDeadline, session.expiresAt.minus(SESSION_CLOCK_SKEW_ALLOWANCE))
                    if (deadline <= now) {
                        Mono.empty()
                    } else {
                        val payload = mapper.writeValueAsString(CachedSession(session, deadline))
                        redis.execute(
                            fillScript,
                            listOf(key(session.sessionId)),
                            listOf(deadline.toEpochMilli().toString(), payload),
                        ).next()
                    }
                }
                .then(Mono.just(true)),
        )
    }

    fun invalidate(
        sessionIds: Collection<SessionId>,
    ) {
        if (sessionIds.isEmpty()) {
            return
        }
        redisOperation(
            Flux.fromIterable(sessionIds)
                .flatMap {
                    redis.unlink(key(it))
                }.then(Mono.just(true)),
        )
    }

    private fun <T : Any> redisOperation(
        operation: Mono<T>,
    ): T? = operation.subscribeOn(Schedulers.boundedElastic())
        .timeout(properties.redisTimeout)
        .onErrorResume { error ->
            logger.debug("Session cache operation failed", error)
            Mono.empty()
        }
        .block()

    private fun key(
        sessionId: SessionId,
    ): String = "messenger:session-validation:v1:${sessionId.value}"
}
