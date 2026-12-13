package com.andrewtinyakov.messenger.auth.repository.session

import com.andrewtinyakov.messenger.auth.config.SESSION_CLOCK_SKEW_ALLOWANCE
import com.andrewtinyakov.messenger.auth.config.SessionCacheProperties
import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.monitoring.SessionCacheMetrics
import com.andrewtinyakov.messenger.auth.monitoring.SessionCacheOperation
import com.andrewtinyakov.messenger.auth.monitoring.SessionFillOutcome
import com.andrewtinyakov.messenger.shared.integration.DependencyUnavailableException
import org.slf4j.LoggerFactory
import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.stereotype.Component
import reactor.core.publisher.Flux
import reactor.core.publisher.Mono
import reactor.core.scheduler.Schedulers
import tools.jackson.databind.ObjectMapper
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.Random
import java.util.random.RandomGenerator

@Component
class SessionCache(
    private val redis: ReactiveStringRedisTemplate,
    mapper: ObjectMapper,
    private val properties: SessionCacheProperties,
    private val clock: Clock,
    private val metrics: SessionCacheMetrics,
    private val random: RandomGenerator = Random(),
) {
    private val logger = LoggerFactory.getLogger(javaClass)
    private val scripts = SessionCacheScripts(redis)
    private val codec = CachedSessionCodec(mapper)
    private val breaker = SessionCacheCircuitBreaker(properties.circuitBreaker, clock)

    internal fun find(
        sessionIds: Collection<SessionId>,
    ): SessionCacheLookup? {
        if (properties.ttl.isZero) {
            return null
        }
        val replies = lookUp(sessionIds) ?: return null
        val now = clock.instant()
        val sessions = replies.mapNotNull { (sessionId, reply) ->
            cachedSession(sessionId, reply, now)
                ?.let {
                    sessionId to it
                }
        }.toMap()
        val fillAuthorities = replies.mapNotNull { (sessionId, reply) ->
            reply.fillAuthority()
                ?.let {
                    sessionId to it
                }
        }.toMap()
        return SessionCacheLookup(sessions, fillAuthorities)
    }

    internal fun fill(
        sessions: Collection<AuthenticatedSession>,
        readStartedAt: Instant,
        fillAuthorities: Map<SessionId, RedisAuthority>,
    ) {
        val now = clock.instant()
        if (properties.ttl.isZero || sessions.isEmpty()) {
            return
        }
        val fills = sessions.mapNotNull { session ->
            val authority = fillAuthorities[session.sessionId] ?: return@mapNotNull null
            SessionFill(session, authority, fillDeadline(session, readStartedAt))
                .takeIf {
                    it.deadline > now
                }
        }
        if (fills.isEmpty()) {
            return
        }
        validationOperation(
            SessionCacheOperation.FILL,
            Flux.fromIterable(fills)
                .flatMap(::store)
                .doOnNext { reply ->
                    metrics.filled(reply.outcome())
                }
                .then(Mono.just(true)),
        )
    }

    private fun lookUp(
        sessionIds: Collection<SessionId>,
    ): Map<SessionId, SessionLookupReply>? = validationOperation(
        SessionCacheOperation.LOOKUP,
        Flux.fromIterable(sessionIds)
            .flatMap { sessionId ->
                scripts.find(SessionCacheKeys.of(sessionId))
                    .map {
                        sessionId to it
                    }
            }
            .collectMap({ it.first }, { it.second }),
    )

    private fun cachedSession(
        sessionId: SessionId,
        reply: SessionLookupReply,
        now: Instant,
    ): AuthenticatedSession? {
        if (reply !is SessionLookupReply.Found) {
            return null
        }
        val entry = codec.decode(reply.payload)
        return entry?.session?.takeIf {
            it.sessionId == sessionId && entry.validUntil > now && it.expiresAt > now
        }
    }

    private fun SessionLookupReply.fillAuthority(): RedisAuthority? = when (this) {
        SessionLookupReply.Refused -> null
        is SessionLookupReply.Miss -> authority
        is SessionLookupReply.Found -> authority
    }

    private fun fillDeadline(
        session: AuthenticatedSession,
        readStartedAt: Instant,
    ): Instant = minOf(readStartedAt.plus(jitteredTtl()), session.expiresAt.minus(SESSION_CLOCK_SKEW_ALLOWANCE))

    private fun store(
        fill: SessionFill,
    ): Mono<FillReply> = scripts.fill(
        keys = SessionCacheKeys.of(fill.session.sessionId),
        authority = fill.authority,
        deadline = fill.deadline,
        payload = codec.encode(CachedSession(fill.session, fill.deadline)),
    )

    private fun FillReply.outcome(): SessionFillOutcome = when (this) {
        FillReply.ACCEPTED -> SessionFillOutcome.ACCEPTED
        FillReply.REJECTED -> SessionFillOutcome.REJECTED
    }

    fun fenceRevokedSessions(
        sessionIds: Collection<SessionId>,
    ) {
        val fences = Flux.fromIterable(sessionIds)
            .flatMap { sessionId ->
                scripts.fence(SessionCacheKeys.of(sessionId), properties.revocationFenceTtl)
            }
            .filter {
                it == FenceReply.CONFIRMED
            }
            .count()
            .doOnNext { count ->
                check(count == sessionIds.size.toLong()) {
                    "Redis did not confirm every session revocation fence"
                }
            }
        bounded(fences)
            .doOnError {
                metrics.failed(SessionCacheOperation.FENCE)
            }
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
        validationOperation(
            SessionCacheOperation.EVICTION,
            Flux.fromIterable(sessionIds)
                .flatMap {
                    redis.unlink(SessionCacheKeys.of(it).entry)
                }.then(Mono.just(true)),
        )
    }

    private fun jitteredTtl(): Duration {
        val reduction = properties.ttl.toNanos() * properties.ttlJitter * random.nextDouble()
        return properties.ttl.minusNanos(reduction.toLong())
    }

    private fun <T : Any> validationOperation(
        operation: SessionCacheOperation,
        work: Mono<T>,
    ): T? {
        if (!breaker.tryAcquire()) {
            metrics.skipped(operation)
            return null
        }
        return runCatching {
            bounded(work).block()
        }
            .onSuccess {
                breaker.recordSuccess()
            }
            .onFailure { error ->
                logger.debug("Session cache operation failed", error)
                metrics.failed(operation)
                if (breaker.recordFailure() == BreakerTransition.OPENED) {
                    metrics.breakerOpened()
                }
            }
            .getOrNull()
    }

    private fun <T : Any> bounded(
        operation: Mono<T>,
    ): Mono<T> = operation.subscribeOn(Schedulers.boundedElastic()).timeout(properties.redisTimeout)
}
