package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.config.SessionCacheProperties
import com.andrewtinyakov.messenger.auth.model.SessionCredentials
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.monitoring.SessionCacheMetrics
import com.andrewtinyakov.messenger.auth.repository.SessionRepository
import com.andrewtinyakov.messenger.auth.repository.session.RedisAuthority
import com.andrewtinyakov.messenger.auth.repository.session.SessionCache
import com.andrewtinyakov.messenger.auth.repository.session.SessionCacheKeys
import com.andrewtinyakov.messenger.auth.repository.session.SessionCacheLookup
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionRequest
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionResponse
import com.andrewtinyakov.messenger.infrastructure.database.ApiRoutingDataSource
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import com.andrewtinyakov.messenger.ws.grpc.ChatAuthorizationGrpcService
import com.andrewtinyakov.messenger.ws.grpc.RecordingObserver
import com.andrewtinyakov.messenger.ws.repository.ChannelAuthorizationRepository
import com.andrewtinyakov.messenger.ws.repository.GroupAuthorizationRepository
import com.andrewtinyakov.messenger.ws.repository.PresenceRepository
import io.grpc.Context
import io.micrometer.core.instrument.MeterRegistry
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.clearInvocations
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.spy
import org.mockito.Mockito.times
import org.mockito.Mockito.verify
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.dao.CannotAcquireLockException
import org.springframework.data.redis.core.StringRedisTemplate
import org.springframework.test.context.TestPropertySource
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean
import java.time.Clock
import java.time.Duration
import java.time.OffsetDateTime
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@EnabledIfEnvironmentVariable(named = "REDIS_TEST_URL", matches = ".+")
@TestPropertySource(
    properties = [
        $$"spring.data.redis.url=${REDIS_TEST_URL}",
        "messenger.auth.session-cache.ttl=30s",
        "messenger.auth.session-cache.redis-timeout=500ms",
        "messenger.scheduling.enabled=false",
    ],
)
class SessionReadCoalescingTests : MessengerIntegrationTest() {
    @Autowired private lateinit var authentication: AuthenticationService

    @Autowired private lateinit var redis: StringRedisTemplate

    @Autowired private lateinit var cache: SessionCache

    @Autowired private lateinit var cacheProperties: SessionCacheProperties

    @Autowired private lateinit var clock: Clock

    @Autowired private lateinit var validation: SessionValidationService

    @Autowired private lateinit var metrics: SessionCacheMetrics

    @Autowired private lateinit var registry: MeterRegistry

    @Autowired private lateinit var groupAuthorizations: GroupAuthorizationRepository

    @Autowired private lateinit var presence: PresenceRepository

    @Autowired private lateinit var channelAuthorizations: ChannelAuthorizationRepository

    @Autowired private lateinit var database: ApiRoutingDataSource

    @MockitoSpyBean private lateinit var sessions: SessionRepository

    @Test
    fun `concurrent misses for one session share one PostgreSQL lookup and fill`() {
        val session = register()
        val id = session.session.sessionId
        val paused = pauseFirstCacheableRead(afterRead = false)
        clearInvocations(sessions)
        val coalesced = lookups("coalesced")
        val accepted = fills("accepted")

        val leader = concurrently {
            validation.findActive(id)
        }
        val followers = try {
            assertTrue(paused.reached.await(5, TimeUnit.SECONDS))
            val followers = (1..4).map {
                concurrently {
                    validation.findActive(id)
                }
            }
            awaitCondition {
                lookups("coalesced") == coalesced + 4
            }
            followers
        } finally {
            paused.resume.countDown()
        }

        assertEquals(id, leader.get(5, TimeUnit.SECONDS)?.sessionId)
        followers.forEach {
            assertEquals(id, it.get(5, TimeUnit.SECONDS)?.sessionId)
        }
        verifyCacheableReads(1)
        assertEquals(accepted + 1, fills("accepted"))
        assertTrue(redis.hasKey(key(id)))
    }

    @Test
    fun `a failed shared PostgreSQL lookup fails every waiter`() {
        val session = register()
        val id = session.session.sessionId
        val fetched = CountDownLatch(1)
        val resume = CountDownLatch(1)
        doAnswer {
            fetched.countDown()
            check(resume.await(10, TimeUnit.SECONDS))
            throw IllegalStateException("PostgreSQL is unavailable")
        }.`when`(sessions).findCacheableSessions(anySessionIds(), anyTime())
        val coalesced = lookups("coalesced")

        val leader = concurrently {
            validation.findActive(id)
        }
        val follower = try {
            assertTrue(fetched.await(5, TimeUnit.SECONDS))
            concurrently {
                validation.findActive(id)
            }
                .also {
                    awaitCondition {
                        lookups("coalesced") == coalesced + 1
                    }
                }
        } finally {
            resume.countDown()
        }

        for (pending in listOf(leader, follower)) {
            val failure = assertThrows(ExecutionException::class.java) {
                pending.get(5, TimeUnit.SECONDS)
            }
            assertEquals("PostgreSQL is unavailable", failure.cause?.message)
        }
        doAnswer {
            it.callRealMethod()
        }.`when`(sessions).findCacheableSessions(anySessionIds(), anyTime())
        assertEquals(id, validation.findActive(id)?.sessionId)
    }

    @Test
    fun `a validation fenced after revocation commits never joins an earlier in-flight read`() {
        val session = register()
        val id = session.session.sessionId
        val paused = pauseFirstCacheableRead(afterRead = true)
        val coalesced = lookups("coalesced")
        val joinTimeouts = joinTimeouts()

        val earlier = concurrently {
            validation.findActive(id)
        }
        try {
            assertTrue(paused.reached.await(5, TimeUnit.SECONDS))
            authentication.logout(session.token)
            assertTrue(redis.hasKey(fenceKey(id)))

            val later = concurrently {
                validation.findActive(id)
            }
            assertNull(later.get(2, TimeUnit.SECONDS))
            assertEquals(coalesced, lookups("coalesced"))
            assertEquals(joinTimeouts, joinTimeouts())
            assertFalse(earlier.isDone)
        } finally {
            paused.resume.countDown()
        }

        assertEquals(id, earlier.get(5, TimeUnit.SECONDS)?.sessionId)
        assertFalse(redis.hasKey(key(id)))
        assertNull(validation.findActive(id))
    }

    @Test
    fun `a validation never shares a read that fell back to a plain read during a revocation`() {
        val session = register()
        val id = session.session.sessionId
        val paused = pauseFallbackAfterLockConflict()
        val coalesced = lookups("coalesced")
        val accepted = fills("accepted")

        val leader = concurrently {
            validation.findActive(id)
        }
        try {
            assertTrue(paused.reached.await(5, TimeUnit.SECONDS))
            authentication.logout(session.token)
            redis.delete(fenceKey(id))

            val joiner = concurrently {
                validation.findActive(id)
            }
            awaitSettledOrJoined(joiner, coalesced)
            paused.resume.countDown()
            assertNull(joiner.get(5, TimeUnit.SECONDS))
        } finally {
            paused.resume.countDown()
        }

        assertEquals(id, leader.get(5, TimeUnit.SECONDS)?.sessionId)
        assertEquals(accepted, fills("accepted"))
        assertFalse(redis.hasKey(key(id)))
    }

    @Test
    fun `a joined validation reads PostgreSQL itself when the shared read outlasts the join timeout`() {
        val session = register()
        val id = session.session.sessionId
        val boundedValidation = SessionValidationService(
            sessionRepository = sessions,
            cache = cache,
            cacheProperties = cacheProperties.copy(joinTimeout = Duration.ofMillis(300)),
            metrics = metrics,
            clock = clock,
        )
        val paused = pauseFirstCacheableRead(afterRead = false)
        clearInvocations(sessions)
        val coalesced = lookups("coalesced")
        val joinTimeouts = joinTimeouts()
        val accepted = fills("accepted")

        val leader = concurrently {
            boundedValidation.findActive(id)
        }
        try {
            assertTrue(paused.reached.await(5, TimeUnit.SECONDS))
            val joiner = concurrently {
                boundedValidation.findActive(id)
            }
            assertEquals(id, joiner.get(5, TimeUnit.SECONDS)?.sessionId)
            assertEquals(coalesced + 1, lookups("coalesced"))
            assertEquals(joinTimeouts + 1, joinTimeouts())
            assertFalse(leader.isDone)
            assertFalse(redis.hasKey(key(id)))
        } finally {
            paused.resume.countDown()
        }

        assertEquals(id, leader.get(5, TimeUnit.SECONDS)?.sessionId)
        verifyCacheableReads(1)
        assertEquals(accepted + 1, fills("accepted"))
    }

    @Test
    fun `a validation under a promoted Redis primary never joins a read begun under the previous primary`() {
        val session = register()
        val id = session.session.sessionId
        val promotableCache = spy(cache)
        val promotableValidation = validationWith(cacheProperties, promotableCache)
        val paused = pauseFirstCacheableRead(afterRead = true)
        val coalesced = lookups("coalesced")

        val earlier = concurrently {
            promotableValidation.findActive(id)
        }
        val later = try {
            assertTrue(paused.reached.await(5, TimeUnit.SECONDS))
            authentication.logout(session.token)
            missUnder(promotableCache, RedisAuthority("promoted:replica"))
            concurrently {
                promotableValidation.findActive(id)
            }
                .also {
                    awaitSettledOrJoined(it, coalesced)
                }
        } finally {
            paused.resume.countDown()
        }

        assertNull(later.get(5, TimeUnit.SECONDS))
        assertEquals(coalesced, lookups("coalesced"))
        assertEquals(id, earlier.get(5, TimeUnit.SECONDS)?.sessionId)
        assertFalse(redis.hasKey(key(id)))
    }

    @Test
    fun `a validation never joins a read older than the shortest revocation fence lifetime`() {
        val session = register()
        val id = session.session.sessionId
        val shortProperties = cacheProperties.copy(ttl = Duration.ofSeconds(1), revocationFenceTtl = Duration.ofMillis(1500))
        val shortValidation = validationWith(shortProperties)
        val paused = pauseFirstCacheableRead(afterRead = true)
        val coalesced = lookups("coalesced")

        val earlier = concurrently {
            shortValidation.findActive(id)
        }
        val later = try {
            assertTrue(paused.reached.await(5, TimeUnit.SECONDS))
            authentication.logout(session.token)
            Thread.sleep(shortProperties.readFlightJoinWindow.plusMillis(100))
            redis.delete(fenceKey(id))
            concurrently {
                shortValidation.findActive(id)
            }
                .also {
                    awaitSettledOrJoined(it, coalesced)
                    redis.opsForValue().set(fenceKey(id), "1", cacheProperties.revocationFenceTtl)
                }
        } finally {
            paused.resume.countDown()
        }

        assertNull(later.get(5, TimeUnit.SECONDS))
        assertEquals(coalesced, lookups("coalesced"))
        assertEquals(id, earlier.get(5, TimeUnit.SECONDS)?.sessionId)
        assertFalse(redis.hasKey(key(id)))
    }

    @Test
    fun `a gRPC validation stops waiting for a shared read in time to answer before the caller's deadline`() {
        val session = register()
        val id = session.session.sessionId
        val paused = pauseFirstCacheableRead(afterRead = false)
        val coalesced = lookups("coalesced")
        val joinTimeouts = joinTimeouts()
        val patientValidation = validationWith(
            cacheProperties.copy(joinTimeout = Duration.ofSeconds(10), joinFallbackReserve = Duration.ofMillis(300)),
        )
        val grpc = ChatAuthorizationGrpcService(
            sessionValidation = patientValidation,
            clock = clock,
            groupAuthorizationRepository = groupAuthorizations,
            presenceRepository = presence,
            channelAuthorizationRepository = channelAuthorizations,
            database = database,
        )
        val deadlines = Executors.newSingleThreadScheduledExecutor()

        val leader = concurrently {
            patientValidation.findActive(id)
        }
        try {
            assertTrue(paused.reached.await(5, TimeUnit.SECONDS))
            val startedAt = System.nanoTime()
            val response = concurrently {
                Context.current().withDeadlineAfter(GRPC_DEADLINE.toMillis(), TimeUnit.MILLISECONDS, deadlines)
                    .call {
                        RecordingObserver<ValidateSessionResponse>()
                            .also {
                                grpc.validateSession(ValidateSessionRequest.newBuilder().setSessionId(id.value).build(), it)
                            }
                    }
            }.get(5, TimeUnit.SECONDS)
            val elapsed = Duration.ofNanos(System.nanoTime() - startedAt)

            assertEquals(id.value, response.require().sessionId)
            assertTrue(elapsed < GRPC_DEADLINE, "gRPC validation took $elapsed")
            assertEquals(coalesced + 1, lookups("coalesced"))
            assertEquals(joinTimeouts + 1, joinTimeouts())
            assertFalse(leader.isDone)
        } finally {
            paused.resume.countDown()
            deadlines.shutdownNow()
        }

        assertEquals(id, leader.get(5, TimeUnit.SECONDS)?.sessionId)
    }

    private fun validationWith(
        properties: SessionCacheProperties,
        validationCache: SessionCache = cache,
    ) = SessionValidationService(
        sessionRepository = sessions,
        cache = validationCache,
        cacheProperties = properties,
        metrics = metrics,
        clock = clock,
    )

    private fun missUnder(
        promotableCache: SessionCache,
        authority: RedisAuthority,
    ) {
        doAnswer { invocation ->
            val sessionIds = invocation.getArgument<Collection<SessionId>>(0)
            SessionCacheLookup(
                sessions = emptyMap(),
                fillAuthorities = sessionIds.associateWith {
                    authority
                },
            )
        }.`when`(promotableCache).find(anySessionIds())
    }

    private fun awaitSettledOrJoined(
        validation: CompletableFuture<*>,
        coalesced: Double,
    ) {
        awaitCondition {
            validation.isDone || lookups("coalesced") > coalesced
        }
    }

    private fun pauseFirstCacheableRead(
        afterRead: Boolean,
    ): PausedRead {
        val paused = PausedRead()
        val pauseOnce = AtomicBoolean(true)
        doAnswer { invocation ->
            when {
                !pauseOnce.compareAndSet(true, false) -> {
                    invocation.callRealMethod()
                }

                afterRead -> {
                    invocation.callRealMethod()
                        .also {
                            paused.hold()
                        }
                }

                else -> {
                    paused.hold()
                    invocation.callRealMethod()
                }
            }
        }.`when`(sessions).findCacheableSessions(anySessionIds(), anyTime())
        return paused
    }

    private fun pauseFallbackAfterLockConflict(): PausedRead {
        val paused = PausedRead()
        val conflictOnce = AtomicBoolean(true)
        val pauseOnce = AtomicBoolean(true)
        doAnswer { invocation ->
            if (conflictOnce.compareAndSet(true, false)) {
                throw CannotAcquireLockException("Session row is locked by an uncommitted deletion")
            }
            invocation.callRealMethod()
        }.`when`(sessions).findCacheableSessions(anySessionIds(), anyTime())
        doAnswer { invocation ->
            invocation.callRealMethod()
                .also {
                    if (pauseOnce.compareAndSet(true, false)) {
                        paused.hold()
                    }
                }
        }.`when`(sessions).findSessions(anySessionIds(), anyTime())
        return paused
    }

    private fun verifyCacheableReads(
        count: Int,
    ) {
        verify(sessions, times(count)).findCacheableSessions(anySessionIds(), anyTime())
    }

    private fun anySessionIds(): Collection<SessionId> = any<Collection<SessionId>>() ?: emptyList()

    private fun anyTime(): OffsetDateTime = any<OffsetDateTime>() ?: OffsetDateTime.MIN

    private fun lookups(
        outcome: String,
    ): Double = registry.get("messenger.auth.session.cache.lookups").tag("outcome", outcome).counter().count()

    private fun fills(
        outcome: String,
    ): Double = registry.get("messenger.auth.session.cache.fills").tag("outcome", outcome).counter().count()

    private fun joinTimeouts(): Double = registry.get("messenger.auth.session.cache.join.timeouts").counter().count()

    private fun awaitCondition(
        condition: () -> Boolean,
    ) {
        val deadline = clock.instant().plusSeconds(5)
        while (!condition()) {
            check(clock.instant() < deadline) {
                "Condition was not met in time"
            }
            Thread.sleep(10)
        }
    }

    private fun register(): SessionCredentials = authentication.register(username = "flight_${newId()}", password = PASSWORD)

    private fun key(
        sessionId: SessionId,
    ): String = SessionCacheKeys.of(sessionId).entry

    private fun fenceKey(
        sessionId: SessionId,
    ): String = SessionCacheKeys.of(sessionId).fence

    private companion object {
        const val PASSWORD = "an original password"
        val GRPC_DEADLINE: Duration = Duration.ofSeconds(1)
    }
}
