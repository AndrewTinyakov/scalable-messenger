package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.auth.config.SessionCacheProperties
import com.andrewtinyakov.messenger.auth.model.SessionCredentials
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.repository.SessionRepository
import com.andrewtinyakov.messenger.auth.repository.session.SessionCache
import com.andrewtinyakov.messenger.auth.web.controller.ApiSessionInterceptor
import com.andrewtinyakov.messenger.auth.web.controller.SessionCookie
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionRequest
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionResponse
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionsRequest
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionsResponse
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSENGER_OUTBOX_EVENTS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SESSIONS
import com.andrewtinyakov.messenger.infrastructure.redis.RoomAddress
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import com.andrewtinyakov.messenger.shared.integration.DependencyUnavailableException
import com.andrewtinyakov.messenger.shared.web.ApiException
import com.andrewtinyakov.messenger.ws.grpc.ChatAuthorizationGrpcService
import com.andrewtinyakov.messenger.ws.grpc.RecordingObserver
import jakarta.servlet.http.Cookie
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.mockito.ArgumentMatchers.any
import org.mockito.ArgumentMatchers.eq
import org.mockito.Mockito.clearInvocations
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.verify
import org.mockito.Mockito.verifyNoInteractions
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.data.redis.connection.ReactiveRedisConnectionFactory
import org.springframework.data.redis.connection.RedisStandaloneConfiguration
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory
import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.data.redis.core.RedisCallback
import org.springframework.data.redis.core.StringRedisTemplate
import org.springframework.data.redis.core.script.RedisScript
import org.springframework.http.HttpStatus
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.context.TestPropertySource
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean
import org.springframework.transaction.support.TransactionTemplate
import reactor.core.publisher.Flux
import tools.jackson.databind.ObjectMapper
import java.net.ServerSocket
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

@EnabledIfEnvironmentVariable(named = "REDIS_TEST_URL", matches = ".+")
@TestPropertySource(
    properties = [
        $$"spring.data.redis.url=${REDIS_TEST_URL}",
        "messenger.auth.session-cache.ttl=3s",
        "messenger.auth.session-cache.redis-timeout=500ms",
        "messenger.scheduling.enabled=false",
    ],
)
class SessionCacheIntegrationTests : MessengerIntegrationTest() {
    @Autowired private lateinit var authentication: AuthenticationService

    @Autowired private lateinit var management: SessionManagementService

    @Autowired private lateinit var passwordChange: PasswordChangeService

    @Autowired private lateinit var cleanup: SessionCleanupService

    @Autowired private lateinit var interceptor: ApiSessionInterceptor

    @Autowired private lateinit var grpc: ChatAuthorizationGrpcService

    @Autowired private lateinit var cookie: SessionCookie

    @Autowired private lateinit var redis: StringRedisTemplate

    @Autowired private lateinit var cache: SessionCache

    @Autowired private lateinit var cacheProperties: SessionCacheProperties

    @Autowired private lateinit var redisConnectionFactory: ReactiveRedisConnectionFactory

    @Autowired private lateinit var mapper: ObjectMapper

    @Autowired private lateinit var clock: Clock

    @Autowired private lateinit var tx: TransactionTemplate

    @MockitoSpyBean private lateinit var sessions: SessionRepository

    @Test
    fun `HTTP and both gRPC validation methods share hits without PostgreSQL`() {
        val first = register()
        val second = register()
        assertTrue(authenticate(first))
        assertEquals(second.session.sessionId.value, validate(second).sessionId)
        assertTrue(redis.hasKey(key(first)))
        assertTrue(redis.hasKey(key(second)))
        clearInvocations(sessions)

        assertTrue(authenticate(second))
        assertEquals(first.session.sessionId.value, validate(first).sessionId)
        assertEquals(setOf(first.session.sessionId.value, second.session.sessionId.value), validateBatch(first, second))
        verifyNoInteractions(sessions)
    }

    @Test
    fun `cache lifetime is capped by expiry and the configured maximum`() {
        val longLived = register()
        assertTrue(authenticate(longLived))
        assertTrue(redis.getExpire(key(longLived), TimeUnit.MILLISECONDS) in 1..3000)

        val shortLived = register()
        val expiry = OffsetDateTime.now(clock).plusSeconds(2)
        db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, expiry)
            .where(SESSIONS.TOKEN_HASH.eq(shortLived.session.sessionId.value)).execute()
        assertTrue(authenticate(shortLived))
        val beforeTtlRead = clock.instant()
        val ttl = redis.getExpire(key(shortLived), TimeUnit.MILLISECONDS)
        assertTrue(ttl > 0 && beforeTtlRead.plusMillis(ttl) <= expiry.toInstant())

        waitUntil(expiry.toInstant())
        assertRevoked(shortLived)
    }

    @Test
    fun `logout fences a cache hit before committing and rejects a restored entry`() {
        val session = register()
        assertTrue(authenticate(session))
        val cached = checkNotNull(redis.opsForValue().get(key(session)))

        authentication.logout(session.token)

        assertFalse(db.fetchExists(SESSIONS, SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)))
        assertFalse(redis.hasKey(key(session)))
        assertTrue(redis.getExpire(fenceKey(session), TimeUnit.SECONDS) > 3)
        redis.opsForValue().set(key(session), cached, Duration.ofSeconds(30))
        assertRevoked(session)
    }

    @Test
    fun `logout rolls back when Redis cannot confirm the fence`() {
        val session = register()
        assertTrue(authenticate(session))
        val sessionRow = SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)
        val outboxRoom = MESSENGER_OUTBOX_EVENTS.ROOM.eq(RoomAddress.user(session.user.id))

        redisCommand("CLIENT", "PAUSE", "8000", "WRITE")
        try {
            assertThrows(DependencyUnavailableException::class.java) {
                authentication.logout(session.token)
            }
            assertTrue(db.fetchExists(SESSIONS, sessionRow))
            assertFalse(db.fetchExists(MESSENGER_OUTBOX_EVENTS, outboxRoom))
        } finally {
            redisCommand("CLIENT", "UNPAUSE")
        }
        assertTrue(authenticate(session))
        authentication.logout(session.token)
        assertRevoked(session)
        assertEquals(1, db.fetchCount(MESSENGER_OUTBOX_EVENTS, outboxRoom))
    }

    @Test
    fun `logout of an expired session succeeds while Redis cannot confirm a fence`() {
        val session = register()
        val sessionRow = SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)
        db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, OffsetDateTime.now(clock).minusSeconds(1)).where(sessionRow).execute()

        redisCommand("CLIENT", "PAUSE", "8000", "WRITE")
        try {
            authentication.logout(session.token)
        } finally {
            redisCommand("CLIENT", "UNPAUSE")
        }

        assertFalse(db.fetchExists(SESSIONS, sessionRow))
        assertFalse(redis.hasKey(fenceKey(session)))
    }

    @Test
    fun `a writer with caching off fences entries from writers with caching on without a drain`() {
        val session = register()
        assertTrue(authenticate(session))
        val disabledCache = SessionCache(
            redis = ReactiveStringRedisTemplate(redisConnectionFactory),
            mapper = mapper,
            properties = cacheProperties.copy(ttl = Duration.ZERO),
            clock = clock,
        )
        val termination = SessionTerminationService(disabledCache)
        val sessionId = session.session.sessionId
        val started = System.nanoTime()

        tx.executeWithoutResult {
            assertNotNull(sessions.deleteSession(sessionId))
            termination.afterDeletion(listOf(sessionId))
        }

        assertTrue(Duration.ofNanos(System.nanoTime() - started) < Duration.ofSeconds(2))
        assertTrue(redis.hasKey(fenceKey(session)))
        assertFalse(redis.hasKey(key(session)))
        assertRevoked(session)
    }

    @Test
    fun `single revocation and revoke others remove warmed sessions`() {
        val caller = register()
        val single = login(caller)
        val other = login(caller)

        assertTrue(authenticate(single))
        management.revokeSession(caller.session, single.session.sessionId)
        assertRevoked(single)

        assertTrue(authenticate(other))
        assertEquals(1, management.revokeOtherSessions(caller.session))
        assertRevoked(other)
        assertTrue(authenticate(caller))
    }

    @Test
    fun `password rotation rejects all warmed sessions and accepts the replacement`() {
        val caller = register()
        val other = login(caller)
        assertEquals(2, validateBatch(caller, other).size)
        assertTrue(redis.hasKey(key(caller)))
        assertTrue(redis.hasKey(key(other)))

        val rotated = passwordChange.changePassword(
            userId = caller.user.id,
            currentSessionId = caller.session.sessionId,
            currentPassword = PASSWORD,
            newPassword = "a different password",
        )

        assertEquals(emptySet<String>(), validateBatch(caller, other))
        assertTrue(authenticate(rotated.credentials))
    }

    @Test
    fun `expired cleanup removes the PostgreSQL row after the Redis entry expires`() {
        val session = register()
        val expiry = OffsetDateTime.now(clock).plusSeconds(2)
        db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, expiry)
            .where(SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)).execute()
        assertTrue(authenticate(session))
        assertTrue(redis.hasKey(key(session)))

        waitUntil(expiry.toInstant())
        cleanup.deleteExpiredSessions()

        assertFalse(db.fetchExists(SESSIONS, SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)))
        assertFalse(redis.hasKey(key(session)))
        assertFalse(redis.hasKey(fenceKey(session)))
        assertRevoked(session)
    }

    @Test
    fun `a lookup paused after PostgreSQL cannot fill after revocation commits`() {
        val session = register()
        val fetched = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val pauseOnce = AtomicBoolean(true)
        doAnswer { invocation ->
            val result = invocation.callRealMethod()
            if (pauseOnce.compareAndSet(true, false)) {
                fetched.countDown()
                check(resume.await(10, TimeUnit.SECONDS))
            }
            result
        }.`when`(sessions).findCacheableSessions(any<Collection<SessionId>>() ?: emptyList(), any<OffsetDateTime>() ?: OffsetDateTime.MIN)

        val earlier = concurrently {
            validate(session)
        }
        try {
            assertTrue(fetched.await(5, TimeUnit.SECONDS))
            authentication.logout(session.token)
            assertTrue(redis.hasKey(fenceKey(session)))
        } finally {
            resume.countDown()
        }
        assertEquals(session.session.sessionId.value, earlier.get(5, TimeUnit.SECONDS).sessionId)
        assertFalse(redis.hasKey(key(session)))
        assertRevoked(session)
    }

    @Test
    fun `Redis rejects a fill submitted before the deadline and delivered after it`() {
        val session = register().session
        val authorities = checkNotNull(cache.find(listOf(session.sessionId))).fillAuthorities
        assertTrue(authorities.containsKey(session.sessionId))
        val started = clock.instant()
        val deadline = started.plus(cacheProperties.ttl)
        val scriptReply = AtomicReference<Any>()
        val delayedRedis = object : ReactiveStringRedisTemplate(redisConnectionFactory) {
            override fun <T : Any> execute(
                script: RedisScript<T>,
                keys: List<String>,
                args: List<*>,
            ): Flux<T> = Flux.defer {
                check(clock.instant() < deadline)
                waitUntil(deadline.plusMillis(100))
                super.execute(script, keys, args).doOnNext(scriptReply::set)
            }
        }
        val delayedCache = SessionCache(
            redis = delayedRedis,
            mapper = mapper,
            properties = cacheProperties.copy(redisTimeout = Duration.ofSeconds(5)),
            clock = clock,
        )

        delayedCache.fill(listOf(session), readStartedAt = started, fillAuthorities = authorities)

        assertEquals(0L, scriptReply.get())
        assertFalse(redis.hasKey(key(session.sessionId)))
    }

    @Test
    fun `Redis ignores entries and fills issued by a previous primary`() {
        val session = register()
        val id = session.session.sessionId
        val oldAuthority = "${"0".repeat(40)}:${"0".repeat(40)}"
        cache.fill(listOf(session.session), readStartedAt = clock.instant(), fillAuthorities = mapOf(id to oldAuthority))
        assertFalse(redis.hasKey(key(session)))

        assertTrue(authenticate(session))
        val cached = checkNotNull(redis.opsForValue().get(key(session)))
        val oldEntry = oldAuthority + "\n" + cached.substringAfter('\n')
        redis.opsForValue().set(key(session), oldEntry, Duration.ofSeconds(3))
        clearInvocations(sessions)
        assertTrue(authenticate(session))
        verify(sessions).findCacheableSessions(eq(listOf(id)) ?: emptyList(), any<OffsetDateTime>() ?: OffsetDateTime.MIN)
    }

    @Test
    fun `an uncommitted deletion allows validation without filling Redis`() {
        val session = register()
        Executors.newVirtualThreadPerTaskExecutor()
            .use { executor ->
                tx.executeWithoutResult { status ->
                    assertEquals(1, db.deleteFrom(SESSIONS).where(SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)).execute())
                    status.setRollbackOnly()
                    val read = executor.submit<ValidateSessionResponse> {
                        validate(session)
                    }
                    assertEquals(session.session.sessionId.value, read.get(2, TimeUnit.SECONDS).sessionId)
                    assertFalse(redis.hasKey(key(session)))
                }
            }
        assertTrue(authenticate(session))
        assertTrue(redis.hasKey(key(session)))
    }

    @Test
    fun `an unreachable Redis falls back to PostgreSQL for valid and invalid sessions`() {
        val session = register()
        val port = ServerSocket(0)
            .use {
                it.localPort
            }
        val factory = LettuceConnectionFactory(RedisStandaloneConfiguration("127.0.0.1", port))
        factory.afterPropertiesSet()
        try {
            val cache = SessionCache(
                redis = ReactiveStringRedisTemplate(factory),
                mapper = mapper,
                properties = cacheProperties.copy(redisTimeout = Duration.ofMillis(100)),
                clock = clock,
            )
            val validation = SessionValidationService(sessionRepository = sessions, cache = cache, clock = clock)
            val unknown = SessionId("0".repeat(64))
            assertEquals(session.session.sessionId, validation.findActive(session.session.sessionId)?.sessionId)
            assertNull(validation.findActive(unknown))
        } finally {
            factory.destroy()
        }
    }

    @Test
    fun `the interceptor renews a due session and subsequent hits need no database update`() {
        val session = register()
        val old = OffsetDateTime.now(clock).minusDays(2)
        val expiry = OffsetDateTime.now(clock).plusDays(60).withNano(0)
        val tokenHash = SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)
        db.update(SESSIONS).set(SESSIONS.LAST_USED_AT, old).set(SESSIONS.EXPIRES_AT, expiry).where(tokenHash).execute()
        assertEquals(session.session.sessionId.value, validate(session).sessionId)
        assertTrue(redis.hasKey(key(session)))

        assertTrue(authenticate(session))
        val renewed = db.select(SESSIONS.LAST_USED_AT, SESSIONS.EXPIRES_AT).from(SESSIONS).where(tokenHash).fetchSingle()
        assertNotNull(renewed.value1())
        assertTrue(renewed.value1()!!.isAfter(old))
        assertEquals(expiry.toInstant(), renewed.value2()?.toInstant())
        assertTrue(authenticate(session))
        clearInvocations(sessions)
        assertTrue(authenticate(session))
        verifyNoInteractions(sessions)
    }

    private fun register(): SessionCredentials = authentication.register(username = "cache_${newId()}", password = PASSWORD)

    private fun login(
        session: SessionCredentials,
    ): SessionCredentials = authentication.login(username = session.user.username, password = PASSWORD)

    private fun authenticate(
        session: SessionCredentials,
    ): Boolean {
        val request = MockHttpServletRequest()
            .apply {
                setCookies(Cookie(cookie.name, session.token.value))
            }
        return interceptor.preHandle(request, MockHttpServletResponse(), Any())
    }

    private fun validate(
        session: SessionCredentials,
    ): ValidateSessionResponse {
        val request = ValidateSessionRequest.newBuilder().setSessionId(session.session.sessionId.value).build()
        return RecordingObserver<ValidateSessionResponse>()
            .also {
                grpc.validateSession(request, it)
            }.require()
    }

    private fun validateBatch(
        vararg sessions: SessionCredentials,
    ): Set<String> {
        val request = ValidateSessionsRequest.newBuilder().addAllSessionIds(
            sessions.map {
                it.session.sessionId.value
            },
        ).build()
        return RecordingObserver<ValidateSessionsResponse>()
            .also {
                grpc.validateSessions(request, it)
            }.require()
            .sessionsList.map {
                it.sessionId
            }.toSet()
    }

    private fun assertRevoked(
        session: SessionCredentials,
    ) {
        assertEquals(
            HttpStatus.UNAUTHORIZED,
            assertThrows(ApiException::class.java) {
                authenticate(session)
            }.status,
        )
        assertEquals(emptySet<String>(), validateBatch(session))
    }

    private fun key(
        session: SessionCredentials,
    ): String = key(session.session.sessionId)

    private fun key(
        sessionId: SessionId,
    ): String = "messenger:session-validation:v2:{${sessionId.value}}"

    private fun fenceKey(
        session: SessionCredentials,
    ): String = "${key(session)}:revoked"

    private fun redisCommand(
        command: String,
        vararg args: String,
    ) {
        redis.execute(
            RedisCallback { connection ->
                connection.execute(command, *args.map(String::toByteArray).toTypedArray())
            },
        )
    }

    private fun waitUntil(
        time: Instant,
    ) {
        val remaining = Duration.between(clock.instant(), time).plusMillis(1)
        if (remaining > Duration.ZERO) {
            Thread.sleep(remaining)
        }
    }

    private companion object {
        const val PASSWORD = "an original password"
    }
}
