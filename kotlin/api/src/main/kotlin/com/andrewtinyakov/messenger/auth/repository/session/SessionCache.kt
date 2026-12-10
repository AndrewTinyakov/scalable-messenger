package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.config.SESSION_CLOCK_SKEW_ALLOWANCE
import com.andrewtinyakov.messenger.auth.config.SessionCacheProperties
import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.shared.integration.DependencyUnavailableException
import org.slf4j.LoggerFactory
import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.stereotype.Component
import reactor.core.publisher.Flux
import reactor.core.publisher.Mono
import reactor.core.scheduler.Schedulers
import tools.jackson.databind.ObjectMapper
import java.time.Clock
import java.time.Instant

@Component
class SessionCache(
    private val redis: ReactiveStringRedisTemplate,
    private val mapper: ObjectMapper,
    private val properties: SessionCacheProperties,
    private val clock: Clock,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    internal fun find(
        sessionIds: Collection<SessionId>,
    ): SessionCacheLookup? {
        if (properties.ttl.isZero) {
            return null
        }
        val replies = redisOperation(
            Flux.fromIterable(sessionIds)
                .flatMap { sessionId ->
                    redis.execute(findSessionScript, keys(sessionId)).next()
                        .map {
                            sessionId to it
                        }
                }
                .collectMap({ it.first }, { it.second }),
        ) ?: return null
        val now = clock.instant()
        val sessions = replies.mapNotNull { (sessionId, reply) ->
            val payload = reply.substringAfter('\n')
            if (payload.isEmpty()) {
                return@mapNotNull null
            }
            val entry = runCatching {
                mapper.readValue(payload, CachedSession::class.java)
            }.getOrNull()
            entry?.session?.takeIf {
                it.sessionId == sessionId && entry.validUntil > now && it.expiresAt > now
            }
                ?.let {
                    sessionId to it
                }
        }.toMap()
        val fillAuthorities = replies.mapValues { (_, reply) ->
            reply.substringBefore('\n')
        }
        return SessionCacheLookup(sessions, fillAuthorities)
    }

    internal fun fill(
        sessions: Collection<AuthenticatedSession>,
        readStartedAt: Instant,
        fillAuthorities: Map<SessionId, String>,
    ) {
        val now = clock.instant()
        val maxDeadline = readStartedAt.plus(properties.ttl)
        if (properties.ttl.isZero || maxDeadline <= now || sessions.isEmpty()) {
            return
        }
        redisOperation(
            Flux.fromIterable(sessions)
                .flatMap { session ->
                    val authority = fillAuthorities[session.sessionId] ?: return@flatMap Mono.empty()
                    val deadline = minOf(maxDeadline, session.expiresAt.minus(SESSION_CLOCK_SKEW_ALLOWANCE))
                    if (deadline <= now) {
                        Mono.empty()
                    } else {
                        val payload = mapper.writeValueAsString(CachedSession(session, deadline))
                        redis.execute(
                            fillSessionScript,
                            keys(session.sessionId),
                            listOf(authority, deadline.toEpochMilli().toString(), payload),
                        ).next()
                    }
                }
                .then(Mono.just(true)),
        )
    }

    fun fenceRevokedSessions(
        sessionIds: Collection<SessionId>,
    ) {
        val ttlMillis = properties.revocationFenceTtl.toMillis().toString()
        val fences = Flux.fromIterable(sessionIds)
            .flatMap { sessionId ->
                redis.execute(revokeSessionScript, keys(sessionId), listOf(ttlMillis)).next()
            }
            .filter {
                it == 1L
            }
            .count()
            .doOnNext { count ->
                check(count == sessionIds.size.toLong()) {
                    "Redis did not confirm every session revocation fence"
                }
            }
        bounded(fences)
            .onErrorMap { error ->
                DependencyUnavailableException("Redis", error)
            }
            .block()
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
    ): T? = bounded(operation)
        .onErrorResume { error ->
            logger.debug("Session cache operation failed", error)
            Mono.empty()
        }
        .block()

    private fun <T : Any> bounded(
        operation: Mono<T>,
    ): Mono<T> = operation.subscribeOn(Schedulers.boundedElastic()).timeout(properties.redisTimeout)

    private fun key(
        sessionId: SessionId,
    ): String = "messenger:session-validation:v2:{${sessionId.value}}"

    private fun keys(
        sessionId: SessionId,
    ): List<String> {
        val entry = key(sessionId)
        return listOf(entry, "$entry:revoked")
    }
}
