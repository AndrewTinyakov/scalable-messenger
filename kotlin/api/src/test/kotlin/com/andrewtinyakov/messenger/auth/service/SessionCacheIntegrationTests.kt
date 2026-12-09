package com.andrewtinyakov.messenger.auth.service

import com.andrewtinyakov.messenger.ApiApplication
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
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SESSIONS
import com.andrewtinyakov.messenger.shared.id.newId
import com.andrewtinyakov.messenger.shared.web.ApiException
import com.andrewtinyakov.messenger.ws.grpc.ChatAuthorizationGrpcService
import com.andrewtinyakov.messenger.ws.grpc.RecordingObserver
import jakarta.servlet.http.Cookie
import org.jooq.DSLContext
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.clearInvocations
import org.mockito.Mockito.doAnswer
import org.mockito.Mockito.verifyNoInteractions
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.redis.connection.RedisStandaloneConfiguration
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory
import org.springframework.data.redis.core.ReactiveStringRedisTemplate
import org.springframework.data.redis.core.RedisCallback
import org.springframework.data.redis.core.StringRedisTemplate
import org.springframework.http.HttpStatus
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean
import org.springframework.transaction.support.TransactionTemplate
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

@EnabledIfEnvironmentVariable(named = "REDIS_TEST_URL", matches = ".+")
@EnabledIfEnvironmentVariable(named = "SESSION_CACHE_TEST_DATABASE_URL", matches = ".+")
@SpringBootTest(
    classes = [ApiApplication::class],
    properties = [
        $$"spring.datasource.url=${SESSION_CACHE_TEST_DATABASE_URL}",
        $$"spring.datasource.username=${SESSION_CACHE_TEST_DATABASE_USER:messenger}",
        $$"spring.datasource.password=${SESSION_CACHE_TEST_DATABASE_PASSWORD:messenger}",
        $$"spring.data.redis.url=${REDIS_TEST_URL}",
        "messenger.auth.session-cache.ttl=3s",
        "messenger.auth.session-cache.redis-timeout=500ms",
        "messenger.grpc.enabled=false",
        "messenger.scheduling.enabled=false",
        "spring.rabbitmq.dynamic=false",
        "spring.rabbitmq.listener.simple.auto-startup=false",
    ],
)
class SessionCacheIntegrationTests {
    @Autowired private lateinit var db: DSLContext

    @Autowired private lateinit var authentication: AuthenticationService

    @Autowired private lateinit var management: SessionManagementService

    @Autowired private lateinit var passwordChange: PasswordChangeService

    @Autowired private lateinit var cleanup: SessionCleanupService

    @Autowired private lateinit var interceptor: ApiSessionInterceptor

    @Autowired private lateinit var grpc: ChatAuthorizationGrpcService

    @Autowired private lateinit var cookie: SessionCookie

    @Autowired private lateinit var redis: StringRedisTemplate

    @Autowired private lateinit var mapper: ObjectMapper

    @Autowired private lateinit var clock: Clock

    @Autowired private lateinit var tx: TransactionTemplate

    @Autowired private lateinit var termination: SessionTerminationService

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
    fun `logout revokes a cache hit even while Redis is rejecting the invalidation`() {
        val session = register()
        assertTrue(authenticate(session))
        val cached = checkNotNull(redis.opsForValue().get(key(session)))

        redisCommand("CLIENT", "PAUSE", "8000", "WRITE")
        try {
            authentication.logout(session.token)
            assertFalse(db.fetchExists(SESSIONS, SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)))
            assertRevoked(session)
        } finally {
            redisCommand("CLIENT", "UNPAUSE")
        }
        redis.opsForValue().set(key(session), cached, Duration.ofSeconds(30))
        assertEquals(cached, redis.opsForValue().get(key(session)))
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
    fun `expired cleanup removes an expired row and unlinks its Redis key`() {
        val session = register()
        db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, OffsetDateTime.now(clock).minusSeconds(1))
            .where(SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)).execute()
        redis.opsForValue().set(key(session), "expired residue", Duration.ofSeconds(30))

        cleanup.deleteExpiredSessions()

        assertFalse(db.fetchExists(SESSIONS, SESSIONS.TOKEN_HASH.eq(session.session.sessionId.value)))
        assertFalse(redis.hasKey(key(session)))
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

        Executors.newVirtualThreadPerTaskExecutor()
            .use { executor ->
                val earlier = executor.submit<ValidateSessionResponse> {
                    validate(session)
                }
                try {
                    assertTrue(fetched.await(5, TimeUnit.SECONDS))
                    authentication.logout(session.token)
                } finally {
                    resume.countDown()
                }
                assertEquals(session.session.sessionId.value, earlier.get(5, TimeUnit.SECONDS).sessionId)
            }

        assertFalse(redis.hasKey(key(session)))
        assertRevoked(session)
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
    fun `an interrupted drain rolls back the deletion`() {
        val session = register()
        val sessionId = session.session.sessionId
        Executors.newVirtualThreadPerTaskExecutor()
            .use { executor ->
                executor.submit {
                    assertThrows(IllegalStateException::class.java) {
                        tx.executeWithoutResult {
                            assertNotNull(sessions.deleteSession(sessionId))
                            termination.afterDeletion(listOf(sessionId), mayBeActive = true)
                            Thread.currentThread().interrupt()
                        }
                    }
                }.get(5, TimeUnit.SECONDS)
            }
        assertTrue(db.fetchExists(SESSIONS, SESSIONS.TOKEN_HASH.eq(sessionId.value)))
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
                properties = SessionCacheProperties(ttl = Duration.ofSeconds(3), redisTimeout = Duration.ofMillis(100)),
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
    ): String = "messenger:session-validation:v1:${session.session.sessionId.value}"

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
