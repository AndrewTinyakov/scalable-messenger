package com.andrewtinyakov.messenger.infrastructure.grpc

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.service.AuthenticationService
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.service.ChatMembershipService
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeGroupRequest
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeGroupsRequest
import com.andrewtinyakov.messenger.generated.grpc.ChatAuthorizationGrpc
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionRequest
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionsRequest
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SESSIONS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import com.andrewtinyakov.messenger.ws.grpc.ChatAuthorizationGrpcService
import com.zaxxer.hikari.HikariDataSource
import io.grpc.Status
import io.grpc.StatusRuntimeException
import io.grpc.netty.shaded.io.grpc.netty.GrpcSslContexts
import io.grpc.netty.shaded.io.grpc.netty.NettyChannelBuilder
import io.micrometer.core.instrument.MeterRegistry
import io.micrometer.observation.ObservationRegistry
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.health.actuate.endpoint.HealthEndpoint
import org.springframework.test.context.TestPropertySource
import java.io.File
import java.sql.Connection
import java.time.OffsetDateTime
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

@TestPropertySource(properties = ["spring.datasource.hikari.maximum-pool-size=2"])
class GrpcTransportTests : MessengerIntegrationTest() {
    @Autowired
    private lateinit var chatAuthorizationGrpcService: ChatAuthorizationGrpcService

    @Autowired
    private lateinit var observations: ObservationRegistry

    @Autowired
    private lateinit var metrics: MeterRegistry

    @Autowired
    private lateinit var dataSource: DataSource

    @Autowired
    private lateinit var healthEndpoint: HealthEndpoint

    @Autowired
    private lateinit var authenticationService: AuthenticationService

    @Autowired
    private lateinit var chatService: ChatService

    @Autowired
    private lateinit var chatMembershipService: ChatMembershipService

    private lateinit var server: GrpcServerLifecycle

    @BeforeAll
    fun startServer() {
        server = GrpcServerLifecycle(
            chatAuthorizationGrpcService = chatAuthorizationGrpcService,
            properties = GrpcProperties(
                port = 0,
                bindAddress = "127.0.0.1",
                caFile = fixture("ca.pem").path,
                certFile = fixture("api-cert.pem").path,
                keyFile = fixture("api-key.pem").path,
                allowedClientIdentity = "spiffe://messenger/ws",
            ),
            observations = observations,
        )
        server.start()
    }

    @AfterAll
    fun stopServer() {
        server.stop()
    }

    @Test
    fun `trusted WS certificate resolves persisted session identity over TLS`() {
        val credentials = authenticationService.register(
            "tls_${UUID.randomUUID().toString().replace("-", "").take(20)}",
            "test-password",
            "tls-device",
        )

        val rpcQueries = { rpcQueryCount("messenger.authorization.v1.ChatAuthorization/ValidateSession") }
        val queriesBefore = rpcQueries()
        withClient { client ->
            val response = client.validateSession(
                ValidateSessionRequest.newBuilder().setSessionId(credentials.session.sessionId.value).build(),
            )
            assertTrue(rpcQueries() > queriesBefore, "database work is attributed to the RPC method")
            assertEquals(credentials.session.userId.value, response.userId)
            assertEquals("tls-device", response.deviceId)
            assertEquals(credentials.session.sessionId.value, response.sessionId)
            assertEquals(credentials.session.expiresAt.epochSecond, response.expiresAtUnixSeconds)
        }
    }

    @Test
    fun `gateway validates a session while HTTP holds every primary connection`() {
        val credentials = authenticationService.register(
            "pool_${UUID.randomUUID().toString().replace("-", "").take(20)}",
            "test-password",
            "pool-device",
        )
        val httpPool = dataSource.unwrap(HikariDataSource::class.java)
        val held = mutableListOf<Connection>()
        try {
            repeat(httpPool.maximumPoolSize) {
                held += dataSource.connection
            }
            assertEquals(httpPool.maximumPoolSize, httpPool.hikariPoolMXBean.activeConnections)
            withClient { client ->
                val response = client.validateSession(
                    ValidateSessionRequest.newBuilder().setSessionId(credentials.session.sessionId.value).build(),
                )
                assertEquals(credentials.session.userId.value, response.userId)
                assertEquals("pool-device", response.deviceId)
                assertTrue(metrics.timer("hikaricp.connections.usage", "pool", "api-grpc").count() > 0)
            }
        } finally {
            held.forEach(Connection::close)
        }
    }

    @Test
    fun `HTTP health checks leave the gateway pool available`() {
        val usage = { metrics.find("hikaricp.connections.usage").tag("pool", "api-grpc").timer()?.count() ?: 0L }
        val before = usage()
        healthEndpoint.health()
        assertEquals(before, usage())
    }

    @Test
    fun `client certificate is required by TLS`() {
        withClient(identity = null) { client ->
            assertRpcStatus(Status.Code.UNAVAILABLE) {
                client.validateSession(unknownSession())
            }
        }
    }

    @Test
    fun `client certificate must chain to the configured CA`() {
        withClient(identity = "untrusted") { client ->
            assertRpcStatus(Status.Code.UNAVAILABLE) {
                client.validateSession(unknownSession())
            }
        }
    }

    @Test
    fun `trusted client certificate must contain the allowed URI identity`() {
        withClient(identity = "disallowed") { client ->
            assertRpcStatus(Status.Code.PERMISSION_DENIED) {
                client.validateSession(unknownSession())
            }
            assertRpcStatus(Status.Code.PERMISSION_DENIED) {
                client.authorizeGroup(AuthorizeGroupRequest.newBuilder().setSessionId("0".repeat(64)).setChatId("invalid").build())
            }
            assertRpcStatus(Status.Code.PERMISSION_DENIED) {
                client.authorizeGroups(AuthorizeGroupsRequest.newBuilder().setSessionId("0".repeat(64)).build())
            }
        }
    }

    @Test
    fun `client rejects a server outside its trusted CA`() {
        withClient(ca = "other-ca.pem") { client ->
            assertRpcStatus(Status.Code.UNAVAILABLE) {
                client.validateSession(unknownSession())
            }
        }
    }

    @Test
    fun `client rejects a server with a different DNS identity`() {
        withClient(authority = "wrong-api-grpc") { client ->
            assertRpcStatus(Status.Code.UNAVAILABLE) {
                client.validateSession(unknownSession())
            }
        }
    }

    @Test
    fun `RPCs require a lowercase hex session ID and a live persisted session`() {
        val credentials = authenticationService.register("sid_${UUID.randomUUID().toString().replace("-", "").take(20)}", "test-password")
        val request = ValidateSessionRequest.newBuilder().setSessionId(credentials.session.sessionId.value).build()
        withClient { client ->
            for (invalid in listOf("", "A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), credentials.token.value)) {
                assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                    client.validateSession(request.toBuilder().setSessionId(invalid).build())
                }
            }
            assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                client.validateSession(unknownSession())
            }
            authenticationService.logout(credentials.token)
            assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                client.validateSession(request)
            }
            assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                client.authorizeGroup(
                    AuthorizeGroupRequest.newBuilder().setSessionId(credentials.session.sessionId.value).setChatId(newId()).build(),
                )
            }
            assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                client.authorizeGroups(
                    AuthorizeGroupsRequest.newBuilder().setSessionId(credentials.session.sessionId.value).addChatIds(newId()).build(),
                )
            }
        }
    }

    @Test
    fun `batch session validation returns only live sessions`() {
        fun register(
            prefix: String,
        ) = authenticationService.register("${prefix}_${UUID.randomUUID().toString().replace("-", "").take(20)}", "test-password")
        val live = register("live")
        val loggedOut = register("out")
        val expired = register("old")
        authenticationService.logout(loggedOut.token)
        db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, OffsetDateTime.now().minusSeconds(1))
            .where(SESSIONS.TOKEN_HASH.eq(expired.session.sessionId.value)).execute()
        val ids = listOf(live, loggedOut, expired)
            .map {
                it.session.sessionId.value
            } + "0".repeat(64)

        withClient { client ->
            val response = client.validateSessions(ValidateSessionsRequest.newBuilder().addAllSessionIds(ids).build())
            val session = response.sessionsList.single()
            assertEquals(live.session.sessionId.value, session.sessionId)
            assertEquals(live.session.userId.value, session.userId)
            assertEquals(live.session.expiresAt.epochSecond, session.expiresAtUnixSeconds)
            for (invalid in listOf(
                emptyList(),
                listOf(ids[0], ids[0]),
                listOf("A".repeat(64)),
                List(101) {
                    "%064x".format(it)
                },
            )) {
                assertRpcStatus(Status.Code.INVALID_ARGUMENT) {
                    client.validateSessions(ValidateSessionsRequest.newBuilder().addAllSessionIds(invalid).build())
                }
            }
        }
    }

    @Test
    fun `RPCs reject sessions expired in SQL`() {
        val credentials = authenticationService.register("exp_${UUID.randomUUID().toString().replace("-", "").take(20)}", "test-password")
        db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, OffsetDateTime.now().minusSeconds(1))
            .where(SESSIONS.TOKEN_HASH.eq(credentials.session.sessionId.value)).execute()
        withClient { client ->
            assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                client.validateSession(ValidateSessionRequest.newBuilder().setSessionId(credentials.session.sessionId.value).build())
            }
            assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                client.authorizeGroup(
                    AuthorizeGroupRequest.newBuilder().setSessionId(credentials.session.sessionId.value).setChatId(newId()).build(),
                )
            }
            assertRpcStatus(Status.Code.UNAUTHENTICATED) {
                client.authorizeGroups(
                    AuthorizeGroupsRequest.newBuilder().setSessionId(credentials.session.sessionId.value).addChatIds(newId()).build(),
                )
            }
        }
    }

    @Test
    fun `group RPCs consult current memberships and retain argument validation`() {
        val suffix = UUID.randomUUID().toString().replace("-", "").take(12)
        val owner = authenticationService.register("owner_$suffix", "test-password")
        val member = authenticationService.register("member_$suffix", "test-password")
        val other = authenticationService.register("other_$suffix", "test-password")
        val joined = chatService.createGroup(owner.session.userId, "Joined", listOf(member.session.userId.value).map(::UserId))
        val unjoined = chatService.createGroup(owner.session.userId, "Unjoined", listOf(other.session.userId.value).map(::UserId))
        val single = AuthorizeGroupRequest.newBuilder().setSessionId(member.session.sessionId.value).setChatId(joined.id).build()
        val batch = AuthorizeGroupsRequest.newBuilder().setSessionId(
            member.session.sessionId.value,
        ).addChatIds(joined.id).addChatIds(unjoined.id).build()
        withClient { client ->
            assertEquals("group:${joined.id}", client.authorizeGroup(single).room)
            assertEquals(listOf(joined.id), client.authorizeGroups(batch).authorizedChatIdsList)
            assertRpcStatus(Status.Code.PERMISSION_DENIED) {
                client.authorizeGroup(single.toBuilder().setChatId(unjoined.id).build())
            }
            assertRpcStatus(Status.Code.INVALID_ARGUMENT) {
                client.authorizeGroup(single.toBuilder().setChatId("invalid").build())
            }
            assertRpcStatus(Status.Code.INVALID_ARGUMENT) {
                client.authorizeGroups(batch.toBuilder().clearChatIds().build())
            }
            assertRpcStatus(Status.Code.INVALID_ARGUMENT) {
                client.authorizeGroups(batch.toBuilder().addChatIds(joined.id).build())
            }
            assertRpcStatus(Status.Code.INVALID_ARGUMENT) {
                client.authorizeGroups(batch.toBuilder().clearChatIds().addChatIds("invalid").build())
            }
            assertRpcStatus(Status.Code.INVALID_ARGUMENT) {
                client.authorizeGroups(
                    batch.toBuilder().clearChatIds().addAllChatIds(
                        List(11) {
                            newId()
                        },
                    ).build(),
                )
            }
            chatMembershipService.removeMember(ChatId(joined.id), owner.session.userId, member.session.userId)
            assertRpcStatus(Status.Code.PERMISSION_DENIED) {
                client.authorizeGroup(single)
            }
            assertEquals(emptyList<String>(), client.authorizeGroups(batch).authorizedChatIdsList)
            chatService.addMembers(
                chatId = ChatId(unjoined.id),
                userId = owner.session.userId,
                memberIds = listOf(member.session.userId.value).map(::UserId),
            )
            assertEquals("group:${unjoined.id}", client.authorizeGroup(single.toBuilder().setChatId(unjoined.id).build()).room)
            assertEquals(listOf(unjoined.id), client.authorizeGroups(batch).authorizedChatIdsList)
        }
    }

    @Test
    fun `group authorization rejects direct chats even when the session user is a member`() {
        val credentials = authenticationService.register(username = "direct_${newId().lowercase()}", password = "test-password")
        val chatId = newId()
        db.insertInto(CHATS, CHATS.ID, CHATS.KIND, CHATS.DIRECT_PAIR_KEY).values(chatId, ChatKind.DIRECT, "pair_$chatId").execute()
        db.insertInto(CHAT_MEMBERS, CHAT_MEMBERS.CHAT_ID, CHAT_MEMBERS.USER_ID).values(chatId, credentials.session.userId.value).execute()
        withClient { client ->
            assertRpcStatus(Status.Code.PERMISSION_DENIED) {
                client.authorizeGroup(
                    AuthorizeGroupRequest.newBuilder().setSessionId(credentials.session.sessionId.value).setChatId(chatId).build(),
                )
            }
            assertEquals(
                emptyList<String>(),
                client.authorizeGroups(
                    AuthorizeGroupsRequest.newBuilder().setSessionId(credentials.session.sessionId.value).addChatIds(chatId).build(),
                ).authorizedChatIdsList,
            )
        }
    }

    private fun unknownSession(): ValidateSessionRequest = ValidateSessionRequest.newBuilder().setSessionId("0".repeat(64)).build()

    private fun assertRpcStatus(
        expected: Status.Code,
        action: () -> Unit,
    ) {
        assertEquals(expected, assertThrows(StatusRuntimeException::class.java, action).status.code)
    }

    private fun <T> withClient(
        identity: String? = "ws",
        ca: String = "ca.pem",
        authority: String = "api-grpc",
        action: (ChatAuthorizationGrpc.ChatAuthorizationBlockingStub) -> T,
    ): T {
        val tls = GrpcSslContexts.forClient().trustManager(fixture(ca))
        if (identity != null) {
            tls.keyManager(fixture("$identity-cert.pem"), fixture("$identity-key.pem"))
        }
        val channel = NettyChannelBuilder.forAddress("127.0.0.1", server.boundPort)
            .overrideAuthority(authority)
            .sslContext(tls.build())
            .build()
        try {
            return action(ChatAuthorizationGrpc.newBlockingStub(channel).withDeadlineAfter(5, TimeUnit.SECONDS))
        } finally {
            channel.shutdownNow()
            assertTrue(channel.awaitTermination(5, TimeUnit.SECONDS))
        }
    }

    private fun fixture(
        name: String,
    ): File = File(requireNotNull(javaClass.getResource("/grpc-tls/$name")).toURI())

    private fun rpcQueryCount(
        method: String,
    ): Long =
        metrics.find("messenger.database.query").tags("entrypoint_kind", "rpc", "entrypoint", method).timers()
            .sumOf {
                it.count()
            }
}
