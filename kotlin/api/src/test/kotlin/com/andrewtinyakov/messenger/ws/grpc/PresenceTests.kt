package com.andrewtinyakov.messenger.ws.grpc

import com.andrewtinyakov.messenger.auth.service.AuthenticationService
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.repository.membership.GroupMembershipRepository
import com.andrewtinyakov.messenger.chat.service.ChatMembershipService
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.deletion.model.DeletionScope
import com.andrewtinyakov.messenger.deletion.service.DeletionService
import com.andrewtinyakov.messenger.generated.grpc.BatchOnlineCountMembersRequest
import com.andrewtinyakov.messenger.generated.grpc.BatchOnlineCountMembersResponse
import com.andrewtinyakov.messenger.generated.grpc.LastSeen
import com.andrewtinyakov.messenger.generated.grpc.OnlineCountMembersRequest
import com.andrewtinyakov.messenger.generated.grpc.OnlineCountMembersResponse
import com.andrewtinyakov.messenger.generated.grpc.PresenceLevel
import com.andrewtinyakov.messenger.generated.grpc.PresenceVisibilityRequest
import com.andrewtinyakov.messenger.generated.grpc.PresenceVisibilityResponse
import com.andrewtinyakov.messenger.generated.grpc.RecordLastSeenRequest
import com.andrewtinyakov.messenger.generated.grpc.RecordLastSeenResponse
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SESSIONS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.USERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.enums.ChatKind
import com.andrewtinyakov.messenger.message.model.RequestId
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import com.google.protobuf.TextFormat
import io.grpc.Status
import io.grpc.stub.StreamObserver
import org.jooq.ExecuteContext
import org.jooq.ExecuteListener
import org.jooq.impl.DefaultExecuteListenerProvider
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.transaction.support.TransactionTemplate
import java.nio.file.Path
import java.time.Instant
import java.time.OffsetDateTime
import java.time.temporal.ChronoUnit
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.io.path.readText

class PresenceTests
    @Autowired
    constructor(
        private val authorization: ChatAuthorizationGrpcService,
        private val authentication: AuthenticationService,
        private val chats: ChatService,
        private val memberships: ChatMembershipService,
        private val deletion: DeletionService,
        private val groupMemberships: GroupMembershipRepository,
        private val tx: TransactionTemplate,
    ) : MessengerIntegrationTest() {
        @Test
        fun `visibility is full for self and users sharing a live chat and none otherwise`() {
            val viewer = credentials()
            val member = credentials()
            val removed = credentials()
            val stranger = credentials()
            val chat = chats.createGroup(
                viewer.session.userId,
                "Presence",
                listOf(member, removed)
                    .map {
                        it.session.userId
                    },
            )
            memberships.removeMember(ChatId(chat.id), viewer.session.userId, removed.session.userId)
            val missing = newId()
            val subjects = listOf(missing) + listOf(member, removed, viewer, stranger)
                .map {
                    it.session.userId.value
                }
            val session = viewer.session.sessionId.value
            val seenAt = Instant.now().truncatedTo(ChronoUnit.MILLIS)
            record(member.session.userId.value to seenAt, stranger.session.userId.value to seenAt)

            val visible = withSingleQuery {
                visibility(session, subjects)
            }
            assertEquals(
                subjects,
                visible.map {
                    it.userId
                },
            )

            assertEquals(
                listOf(
                    PresenceLevel.PRESENCE_LEVEL_NONE,
                    PresenceLevel.PRESENCE_LEVEL_FULL,
                    PresenceLevel.PRESENCE_LEVEL_NONE,
                    PresenceLevel.PRESENCE_LEVEL_FULL,
                    PresenceLevel.PRESENCE_LEVEL_NONE,
                ),
                visible.map {
                    it.level
                },
            )
            assertEquals(
                listOf(0L, seenAt.toEpochMilli(), 0L, 0L, 0L),
                visible.map {
                    it.lastSeenUnixMs
                },
            )
            val missingSubject = withSingleQuery {
                visibility(session, listOf(missing))
            }.single()
            assertEquals(missing, missingSubject.userId)
            assertEquals(PresenceLevel.PRESENCE_LEVEL_NONE, missingSubject.level)
            deletion.deleteChat(ChatId(chat.id), viewer.session.userId, RequestId(chat.id), DeletionScope.EVERYONE)
            val formerChat = visibility(session, listOf(viewer.session.userId.value, member.session.userId.value))
            assertEquals(
                listOf(PresenceLevel.PRESENCE_LEVEL_FULL, PresenceLevel.PRESENCE_LEVEL_NONE),
                formerChat.map {
                    it.level
                },
            )
        }

        @Test
        fun `presence reads reject malformed unknown expired and revoked sessions with their existing statuses`() {
            val viewer = credentials()
            val expired = credentials()
            val chat = chats.createGroup(viewer.session.userId, "Sessions", listOf(expired.session.userId))
            val subjects = listOf(viewer.session.userId.value)
            db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, OffsetDateTime.now().minusHours(1))
                .where(SESSIONS.TOKEN_HASH.eq(expired.session.sessionId.value)).execute()
            authentication.logout(viewer.token)

            assertStatus(Status.Code.UNAUTHENTICATED) {
                visibilityCall("invalid", subjects, it)
            }
            assertStatus(Status.Code.UNAUTHENTICATED) {
                onlineCountCall("invalid", chat.id, 2, it)
            }
            for (session in listOf("0".repeat(64), expired.session.sessionId.value, viewer.session.sessionId.value)) {
                withSingleQuery {
                    assertStatus(Status.Code.UNAUTHENTICATED) {
                        visibilityCall(session, subjects, it)
                    }
                }
                withSingleQuery {
                    assertStatus(Status.Code.PERMISSION_DENIED) {
                        onlineCountCall(session, chat.id, 2, it)
                    }
                }
            }
        }

        @Test
        fun `visibility requires bounded distinct subjects`() {
            val active = credentials().session.sessionId.value
            assertStatus(Status.Code.INVALID_ARGUMENT) {
                visibilityCall(active, emptyList(), it)
            }
            assertStatus(Status.Code.INVALID_ARGUMENT) {
                visibilityCall(
                    active,
                    List(501) {
                        newId()
                    },
                    it,
                )
            }
            val repeated = newId()
            assertStatus(Status.Code.INVALID_ARGUMENT) {
                visibilityCall(active, listOf(repeated, repeated), it)
            }
        }

        @Test
        fun `last seen keeps the latest time and is returned with visibility`() {
            val viewer = credentials()
            val member = credentials()
            chats.createGroup(viewer.session.userId, "Last seen", listOf(member.session.userId))
            val later = Instant.now().truncatedTo(ChronoUnit.MILLIS)
            val earlier = later.minusSeconds(3600)

            record(member.session.userId.value to later, member.session.userId.value to earlier)
            record(member.session.userId.value to earlier)

            val seen = visibility(viewer.session.sessionId.value, listOf(member.session.userId.value)).single()
            assertEquals(later.toEpochMilli(), seen.lastSeenUnixMs)
            assertStatus(Status.Code.INVALID_ARGUMENT) {
                authorization.recordLastSeen(lastSeenRequest(member.session.userId.value to later.plusSeconds(3600)), it)
            }
        }

        @Test
        fun `last seen waits for group creation locks in user order instead of deadlocking`() {
            val users = List(2) {
                credentials().session.userId
            }
                .sortedBy {
                    it.value
                }
            db.update(USERS).set(USERS.LAST_SEEN_AT, OffsetDateTime.now()).where(USERS.ID.eq(users.first().value)).execute()
            val firstLocked = CountDownLatch(1)
            val lastSeenStarted = CountDownLatch(1)
            val groupLocks = concurrently {
                tx.execute {
                    groupMemberships.lockUsers(users.take(1))
                    firstLocked.countDown()
                    lastSeenStarted.await(10, TimeUnit.SECONDS)
                    Thread.sleep(200)
                    groupMemberships.lockUsers(users)
                }
            }
            firstLocked.await(10, TimeUnit.SECONDS)
            val seen = Instant.now().truncatedTo(ChronoUnit.MILLIS)
            val lastSeen = concurrently {
                lastSeenStarted.countDown()
                record(
                    *users.reversed()
                        .map {
                            it.value to seen
                        }.toTypedArray(),
                )
            }

            assertEquals(users.toSet(), groupLocks.get(10, TimeUnit.SECONDS))
            lastSeen.get(10, TimeUnit.SECONDS)
        }

        @Test
        fun `online count members lists small groups and only counts large ones`() {
            val owner = credentials()
            val members = List(3) {
                credentials()
            }
            val chat = chats.createGroup(
                owner.session.userId,
                "Count",
                members.map {
                    it.session.userId
                },
            )
            val session = members.first().session.sessionId.value

            for (limit in listOf(4, 5)) {
                val small = withSingleQuery {
                    onlineCount(session, chat.id, limit)
                }
                assertEquals(4, small.memberCount)
                assertEquals(
                    (members + owner).map {
                        it.session.userId.value
                    }.sorted(),
                    small.memberIdsList,
                )
            }

            for (limit in listOf(2, 3)) {
                val large = withSingleQuery {
                    onlineCount(session, chat.id, limit)
                }
                assertEquals(4, large.memberCount)
                assertEquals(emptyList<String>(), large.memberIdsList)
            }

            memberships.removeMember(ChatId(chat.id), owner.session.userId, members.first().session.userId)
            withSingleQuery {
                assertStatus(Status.Code.PERMISSION_DENIED) {
                    onlineCountCall(session, chat.id, 10, it)
                }
            }
            val remaining = onlineCount(owner.session.sessionId.value, chat.id, 3)
            assertEquals(3, remaining.memberCount)
            assertEquals(
                (members.drop(1) + owner).map {
                    it.session.userId.value
                }.sorted(),
                remaining.memberIdsList,
            )
            assertStatus(Status.Code.INVALID_ARGUMENT) {
                onlineCountCall(session, chat.id, 201, it)
            }

            deletion.deleteChat(ChatId(chat.id), owner.session.userId, RequestId(chat.id), DeletionScope.EVERYONE)
            withSingleQuery {
                assertStatus(Status.Code.PERMISSION_DENIED) {
                    onlineCountCall(owner.session.sessionId.value, chat.id, 10, it)
                }
            }
        }

        @Test
        fun `batch roster checks each viewer and reads the roster once`() {
            val owner = credentials()
            val member = credentials()
            val removed = credentials()
            val expired = credentials()
            val revoked = credentials()
            val invited = listOf(member, removed, expired, revoked)
            val chat = chats.createGroup(
                owner.session.userId,
                "Batch count",
                invited.map {
                    it.session.userId
                },
            )
            memberships.removeMember(ChatId(chat.id), owner.session.userId, removed.session.userId)
            db.update(SESSIONS).set(SESSIONS.EXPIRES_AT, OffsetDateTime.now().minusHours(1))
                .where(SESSIONS.TOKEN_HASH.eq(expired.session.sessionId.value)).execute()
            authentication.logout(revoked.token)
            val denied = listOf(removed, expired, revoked)
                .map {
                    it.session.sessionId.value
                } + "0".repeat(64)
            val allowed = listOf(owner, member)
                .map {
                    it.session.sessionId.value
                }

            val response = withSingleQuery {
                batchOnlineCount(chat.id, allowed + denied)
            }
            assertEquals(allowed.toSet(), response.authorizedSessionIdsList.toSet())
            assertEquals(4, response.roster.memberCount)
            assertEquals(
                listOf(owner, member, expired, revoked)
                    .map {
                        it.session.userId.value
                    }.sorted(),
                response.roster.memberIdsList,
            )

            val allDenied = withSingleQuery {
                batchOnlineCount(chat.id, denied)
            }
            assertEquals(BatchOnlineCountMembersResponse.getDefaultInstance(), allDenied)
            deletion.deleteChat(ChatId(chat.id), owner.session.userId, RequestId(chat.id), DeletionScope.EVERYONE)
            assertEquals(
                BatchOnlineCountMembersResponse.getDefaultInstance(),
                withSingleQuery {
                    batchOnlineCount(chat.id, allowed)
                },
            )
        }

        @Test
        fun `batch roster matches the shared fixture for a member and an outsider`() {
            val fixture = Path.of("../../contracts/fixtures/grpc/batch-online-count-members")
            val request = TextFormat.parse(fixture.resolve("request.textproto").readText(), BatchOnlineCountMembersRequest::class.java)
            val expected = TextFormat.parse(fixture.resolve("response.textproto").readText(), BatchOnlineCountMembersResponse::class.java)
            val (outsiderSession, memberSession) = request.sessionIdsList
            val outsiderId = newId()
            val memberId = expected.roster.memberIdsList.single()

            tx.executeWithoutResult {
                db.insertInto(USERS, USERS.ID, USERS.USERNAME, USERS.PASSWORD_HASH)
                    .values(outsiderId, "roster-fixture-outsider", "x")
                    .values(memberId, "roster-fixture-member", "x").execute()
                val expiry = OffsetDateTime.now().plusHours(1)
                db.insertInto(SESSIONS, SESSIONS.TOKEN_HASH, SESSIONS.USER_ID, SESSIONS.DEVICE_ID, SESSIONS.EXPIRES_AT)
                    .values(outsiderSession, outsiderId, "roster-fixture-device", expiry)
                    .values(memberSession, memberId, "roster-fixture-device", expiry).execute()
                db.insertInto(CHATS, CHATS.ID, CHATS.KIND, CHATS.NAME, CHATS.OWNER_ID, CHATS.MEMBER_COUNT)
                    .values(request.chatId, ChatKind.GROUP, "Roster fixture", memberId, 1).execute()
                db.insertInto(CHAT_MEMBERS, CHAT_MEMBERS.CHAT_ID, CHAT_MEMBERS.USER_ID)
                    .values(request.chatId, memberId).execute()
            }

            try {
                val observer = RecordingObserver<BatchOnlineCountMembersResponse>()
                val response = withSingleQuery {
                    authorization.batchOnlineCountMembers(request, observer)
                    observer.require()
                }
                assertEquals(expected, response)
            } finally {
                tx.executeWithoutResult {
                    db.deleteFrom(CHATS).where(CHATS.ID.eq(request.chatId)).execute()
                    db.deleteFrom(SESSIONS).where(SESSIONS.TOKEN_HASH.`in`(request.sessionIdsList)).execute()
                    db.deleteFrom(USERS).where(USERS.ID.`in`(outsiderId, memberId)).execute()
                }
            }
        }

        @Test
        fun `a shared direct chat grants visibility and is ineligible for the group roster`() {
            val viewer = credentials()
            val peer = credentials()
            val directChat = newId()
            val session = viewer.session.sessionId.value
            val peerId = peer.session.userId.value
            db.insertInto(CHATS, CHATS.ID, CHATS.KIND, CHATS.DIRECT_PAIR_KEY)
                .values(directChat, ChatKind.DIRECT, "pair_$directChat").execute()
            db.insertInto(CHAT_MEMBERS, CHAT_MEMBERS.CHAT_ID, CHAT_MEMBERS.USER_ID)
                .values(directChat, viewer.session.userId.value).values(directChat, peerId).execute()

            assertEquals(PresenceLevel.PRESENCE_LEVEL_FULL, visibility(session, listOf(peerId)).single().level)
            withSingleQuery {
                assertStatus(Status.Code.PERMISSION_DENIED) {
                    onlineCountCall(session, directChat, 200, it)
                }
            }
        }

        private fun <T> withSingleQuery(
            action: () -> T,
        ): T {
            var count = 0
            val owner = Thread.currentThread()
            val listener = object : ExecuteListener {
                override fun executeStart(
                    ctx: ExecuteContext,
                ) {
                    if (Thread.currentThread() == owner) {
                        count++
                    }
                }
            }
            val configuration = db.configuration()
            val previous = configuration.executeListenerProviders()
            configuration.set(*previous, DefaultExecuteListenerProvider(listener))
            val result = try {
                action()
            } finally {
                configuration.set(*previous)
            }
            assertEquals(1, count, "SQL statements per authorization call")
            return result
        }

        private fun credentials() = authentication.register("presence_${newId().lowercase()}", "test-password")

        private fun visibility(
            session: String,
            users: List<String>,
        ) =
            RecordingObserver<PresenceVisibilityResponse>()
                .also {
                    visibilityCall(session, users, it)
                }
                .require().subjectsList

        private fun visibilityCall(
            session: String,
            users: List<String>,
            observer: StreamObserver<PresenceVisibilityResponse>,
        ) = authorization.presenceVisibility(
            PresenceVisibilityRequest.newBuilder().setSessionId(session).addAllUserIds(users).build(),
            observer,
        )

        private fun onlineCount(
            session: String,
            chat: String,
            limit: Int,
        ) =
            RecordingObserver<OnlineCountMembersResponse>()
                .also {
                    onlineCountCall(session, chat, limit, it)
                }.require()

        private fun onlineCountCall(
            session: String,
            chat: String,
            limit: Int,
            observer: StreamObserver<OnlineCountMembersResponse>,
        ) = authorization.onlineCountMembers(
            OnlineCountMembersRequest.newBuilder().setSessionId(session).setChatId(chat).setLimit(limit).build(),
            observer,
        )

        private fun batchOnlineCount(
            chat: String,
            sessions: List<String>,
        ): BatchOnlineCountMembersResponse = RecordingObserver<BatchOnlineCountMembersResponse>()
            .also {
                authorization.batchOnlineCountMembers(
                    BatchOnlineCountMembersRequest.newBuilder().setChatId(chat).setLimit(10).addAllSessionIds(sessions).build(),
                    it,
                )
            }.require()

        private fun record(
            vararg entries: Pair<String, Instant>,
        ) {
            RecordingObserver<RecordLastSeenResponse>()
                .also {
                    authorization.recordLastSeen(lastSeenRequest(*entries), it)
                }.require()
        }

        private fun lastSeenRequest(
            vararg entries: Pair<String, Instant>,
        ): RecordLastSeenRequest =
            RecordLastSeenRequest.newBuilder().addAllEntries(
                entries.map { (user, seen) ->
                    LastSeen.newBuilder().setUserId(user).setSeenUnixMs(seen.toEpochMilli()).build()
                },
            ).build()

        private fun <T> assertStatus(
            code: Status.Code,
            call: (StreamObserver<T>) -> Unit,
        ) {
            val reply = RecordingObserver<T>()
            call(reply)
            assertEquals(code, Status.fromThrowable(reply.error).code)
        }
    }
