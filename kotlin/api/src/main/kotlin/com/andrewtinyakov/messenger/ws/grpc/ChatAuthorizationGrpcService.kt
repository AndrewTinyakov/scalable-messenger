package com.andrewtinyakov.messenger.ws.grpc

import com.andrewtinyakov.messenger.auth.model.AuthenticatedSession
import com.andrewtinyakov.messenger.auth.model.SessionId
import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.model.ValidationDeadline
import com.andrewtinyakov.messenger.auth.model.isValidSessionId
import com.andrewtinyakov.messenger.auth.service.SessionValidationService
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeChannelsRequest
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeChannelsResponse
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeGroupRequest
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeGroupResponse
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeGroupsRequest
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeGroupsResponse
import com.andrewtinyakov.messenger.generated.grpc.BatchOnlineCountMembersRequest
import com.andrewtinyakov.messenger.generated.grpc.BatchOnlineCountMembersResponse
import com.andrewtinyakov.messenger.generated.grpc.ChatAuthorizationGrpc
import com.andrewtinyakov.messenger.generated.grpc.OnlineCountMembersRequest
import com.andrewtinyakov.messenger.generated.grpc.OnlineCountMembersResponse
import com.andrewtinyakov.messenger.generated.grpc.PresenceVisibilityRequest
import com.andrewtinyakov.messenger.generated.grpc.PresenceVisibilityResponse
import com.andrewtinyakov.messenger.generated.grpc.RecordLastSeenRequest
import com.andrewtinyakov.messenger.generated.grpc.RecordLastSeenResponse
import com.andrewtinyakov.messenger.generated.grpc.SubjectVisibility
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionRequest
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionResponse
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionsRequest
import com.andrewtinyakov.messenger.generated.grpc.ValidateSessionsResponse
import com.andrewtinyakov.messenger.infrastructure.database.ApiRoutingDataSource
import com.andrewtinyakov.messenger.infrastructure.redis.RoomAddress
import com.andrewtinyakov.messenger.shared.web.ApiException
import com.andrewtinyakov.messenger.ws.model.GroupAuthorization
import com.andrewtinyakov.messenger.ws.model.LastSeen
import com.andrewtinyakov.messenger.ws.model.LatestChannel
import com.andrewtinyakov.messenger.ws.model.OnlineCountMembers
import com.andrewtinyakov.messenger.ws.model.PresenceLevel
import com.andrewtinyakov.messenger.ws.model.PresenceVisibility
import com.andrewtinyakov.messenger.ws.repository.ChannelAuthorizationRepository
import com.andrewtinyakov.messenger.ws.repository.GroupAuthorizationRepository
import com.andrewtinyakov.messenger.ws.repository.PresenceRepository
import io.grpc.Context
import io.grpc.Status
import io.grpc.StatusRuntimeException
import io.grpc.stub.StreamObserver
import org.springframework.stereotype.Component
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.util.concurrent.TimeUnit
import com.andrewtinyakov.messenger.generated.grpc.PresenceLevel as WirePresenceLevel

private const val MAX_SESSIONS_PER_REQUEST = 100
private const val MAX_LAST_SEEN_SKEW_SECONDS = 60L

@Component
class ChatAuthorizationGrpcService(
    private val sessionValidation: SessionValidationService,
    private val clock: Clock,
    private val groupAuthorizationRepository: GroupAuthorizationRepository,
    private val presenceRepository: PresenceRepository,
    private val channelAuthorizationRepository: ChannelAuthorizationRepository,
    private val database: ApiRoutingDataSource,
) : ChatAuthorizationGrpc.ChatAuthorizationImplBase() {
    override fun authorizeChannels(
        request: AuthorizeChannelsRequest,
        responseObserver: StreamObserver<AuthorizeChannelsResponse>,
    ) = respond(responseObserver) {
        val channels = request.channelsList
        if (channels.size > LatestChannel.MAX_PER_REQUEST || channels.size != channels.toSet().size ||
            !channels.all(LatestChannel::isValid)
        ) {
            throw Status.INVALID_ARGUMENT.withDescription("Provide at most ${LatestChannel.MAX_PER_REQUEST} distinct latest channels")
                .asRuntimeException()
        }
        val groups = channels.mapNotNull { channel ->
            LatestChannel.group(channel)
                ?.let {
                    channel to it
                }
        }
        val readable = channelAuthorizationRepository.readableGroups(
            requireSessionId(request.sessionId),
            groups.map {
                it.second
            },
            OffsetDateTime.now(clock),
        ) ?: throw Status.UNAUTHENTICATED.withDescription("Session expired or revoked").asRuntimeException()
        AuthorizeChannelsResponse.newBuilder().addAllAuthorizedChannels(
            groups.filter {
                it.second in readable
            }
                .map {
                    it.first
                },
        ).build()
    }

    override fun validateSession(
        request: ValidateSessionRequest,
        responseObserver: StreamObserver<ValidateSessionResponse>,
    ) =
        respond(responseObserver) {
            requireSession(request.sessionId).toResponse()
        }

    override fun validateSessions(
        request: ValidateSessionsRequest,
        responseObserver: StreamObserver<ValidateSessionsResponse>,
    ) =
        respond(responseObserver) {
            val sessions = sessionValidation.findActive(
                requireSessionIds(request.sessionIdsList, MAX_SESSIONS_PER_REQUEST),
                callerDeadline(),
            )
            ValidateSessionsResponse.newBuilder().addAllSessions(
                sessions.map {
                    it.toResponse()
                },
            ).build()
        }

    override fun authorizeGroup(
        request: AuthorizeGroupRequest,
        responseObserver: StreamObserver<AuthorizeGroupResponse>,
    ) =
        respond(responseObserver) {
            val sessionId = requireSessionId(request.sessionId)
            val parsedChatId = runCatching {
                requireChatId(request.chatId)
            }
            val authorization = requireGroupAuthorization(sessionId = sessionId, chatIds = listOfNotNull(parsedChatId.getOrNull()))
            val chatId = parsedChatId.getOrThrow()
            if (chatId !in authorization.authorizedChatIds) {
                throw Status.PERMISSION_DENIED.withDescription("Not a group member").asRuntimeException()
            }
            AuthorizeGroupResponse.newBuilder().setRoom(RoomAddress.group(chatId)).build()
        }

    override fun authorizeGroups(
        request: AuthorizeGroupsRequest,
        responseObserver: StreamObserver<AuthorizeGroupsResponse>,
    ) =
        respond(responseObserver) {
            val ids = request.chatIdsList
            if (ids.size !in 1..GroupAuthorization.MAX_CHATS_PER_REQUEST || ids.size != ids.toSet().size) {
                throw Status.INVALID_ARGUMENT.withDescription("Provide 1 to ${GroupAuthorization.MAX_CHATS_PER_REQUEST} distinct chat IDs")
                    .asRuntimeException()
            }
            val chatIds = ids.map(::requireChatId)
            val authorization = requireGroupAuthorization(sessionId = requireSessionId(request.sessionId), chatIds = chatIds)
            val allowed = authorization.authorizedChatIds
            AuthorizeGroupsResponse.newBuilder().addAllAuthorizedChatIds(
                chatIds.filter(allowed::contains)
                    .map {
                        it.value
                    },
            ).build()
        }

    override fun presenceVisibility(
        request: PresenceVisibilityRequest,
        responseObserver: StreamObserver<PresenceVisibilityResponse>,
    ) =
        respond(responseObserver) {
            val ids = request.userIdsList
            if (ids.size !in 1..PresenceVisibility.MAX_SUBJECTS || ids.size != ids.toSet().size) {
                throw Status.INVALID_ARGUMENT.withDescription("Provide 1 to ${PresenceVisibility.MAX_SUBJECTS} distinct users")
                    .asRuntimeException()
            }
            val subjects = presenceRepository.presenceVisibility(
                requireSessionId(request.sessionId),
                ids.map(::requireUserId),
                OffsetDateTime.now(clock),
            ) ?: throw Status.UNAUTHENTICATED.withDescription("Session expired or revoked").asRuntimeException()
            PresenceVisibilityResponse.newBuilder().addAllSubjects(
                subjects.map {
                    it.toResponse()
                },
            ).build()
        }

    override fun onlineCountMembers(
        request: OnlineCountMembersRequest,
        responseObserver: StreamObserver<OnlineCountMembersResponse>,
    ) =
        respond(responseObserver) {
            val limit = requireOnlineCountLimit(request.limit)
            val members = findOnlineCountMembers(
                listOf(requireSessionId(request.sessionId)),
                request.chatId,
                limit,
            ) ?: throw Status.PERMISSION_DENIED.withDescription("Online count access denied").asRuntimeException()
            members.toResponse()
        }

    override fun batchOnlineCountMembers(
        request: BatchOnlineCountMembersRequest,
        responseObserver: StreamObserver<BatchOnlineCountMembersResponse>,
    ) = respond(responseObserver) {
        val sessions = requireSessionIds(request.sessionIdsList, OnlineCountMembers.MAX_SESSIONS)
        val members = findOnlineCountMembers(sessions, request.chatId, requireOnlineCountLimit(request.limit))
            ?: return@respond BatchOnlineCountMembersResponse.getDefaultInstance()
        BatchOnlineCountMembersResponse.newBuilder()
            .addAllAuthorizedSessionIds(members.authorizedSessions.map(SessionId::value))
            .setRoster(members.toResponse())
            .build()
    }

    private fun findOnlineCountMembers(
        sessions: List<SessionId>,
        chatId: String,
        limit: Int,
    ): OnlineCountMembers? = presenceRepository.onlineCountMembers(sessions, requireChatId(chatId), limit, OffsetDateTime.now(clock))

    private fun requireOnlineCountLimit(
        limit: Int,
    ): Int {
        if (limit !in 1..OnlineCountMembers.MAX_MEMBERS) {
            throw Status.INVALID_ARGUMENT.withDescription("Limit must be 1 to ${OnlineCountMembers.MAX_MEMBERS}").asRuntimeException()
        }
        return limit
    }

    private fun OnlineCountMembers.toResponse(): OnlineCountMembersResponse = OnlineCountMembersResponse.newBuilder()
        .setMemberCount(memberCount)
        .addAllMemberIds(memberIds.map(UserId::value))
        .build()

    override fun recordLastSeen(
        request: RecordLastSeenRequest,
        responseObserver: StreamObserver<RecordLastSeenResponse>,
    ) =
        respond(responseObserver) {
            if (request.entriesCount > LastSeen.MAX_ENTRIES) {
                throw Status.INVALID_ARGUMENT.withDescription("Provide at most ${LastSeen.MAX_ENTRIES} entries").asRuntimeException()
            }
            val latest = Instant.now(clock).plusSeconds(MAX_LAST_SEEN_SKEW_SECONDS)
            val entries = request.entriesList.map {
                val seenAt = Instant.ofEpochMilli(it.seenUnixMs)
                if (it.seenUnixMs <= 0 || seenAt.isAfter(latest)) {
                    throw Status.INVALID_ARGUMENT.withDescription("Invalid last seen time").asRuntimeException()
                }
                LastSeen(requireUserId(it.userId), seenAt.atOffset(ZoneOffset.UTC))
            }
            presenceRepository.recordLastSeen(entries)
            RecordLastSeenResponse.getDefaultInstance()
        }

    private fun PresenceVisibility.toResponse(): SubjectVisibility = SubjectVisibility.newBuilder()
        .setUserId(userId.value)
        .setLevel(
            when (level) {
                PresenceLevel.NONE -> WirePresenceLevel.PRESENCE_LEVEL_NONE
                PresenceLevel.COARSE -> WirePresenceLevel.PRESENCE_LEVEL_COARSE
                PresenceLevel.FULL -> WirePresenceLevel.PRESENCE_LEVEL_FULL
            },
        )
        .setLastSeenUnixMs(lastSeenAt?.toInstant()?.toEpochMilli() ?: 0)
        .build()

    private fun AuthenticatedSession.toResponse(): ValidateSessionResponse = ValidateSessionResponse.newBuilder()
        .setUserId(userId.value)
        .setDeviceId(deviceId.value)
        .setSessionId(sessionId.value)
        .setExpiresAtUnixSeconds(expiresAt.epochSecond)
        .build()

    private fun requireSession(
        value: String,
    ): AuthenticatedSession =
        sessionValidation.findActive(requireSessionId(value), callerDeadline())
            ?: throw Status.UNAUTHENTICATED.withDescription("Session expired or revoked").asRuntimeException()

    private fun callerDeadline(): ValidationDeadline? = Context.current().deadline
        ?.let {
            ValidationDeadline.after(Duration.ofNanos(it.timeRemaining(TimeUnit.NANOSECONDS)))
        }

    private fun requireGroupAuthorization(
        sessionId: SessionId,
        chatIds: List<ChatId>,
    ): GroupAuthorization =
        groupAuthorizationRepository.findAuthorization(sessionId = sessionId, now = OffsetDateTime.now(clock), chatIds = chatIds)
            ?: throw Status.UNAUTHENTICATED.withDescription("Session expired or revoked").asRuntimeException()

    private fun requireSessionId(
        value: String,
    ): SessionId {
        if (!isValidSessionId(value)) {
            throw Status.UNAUTHENTICATED.withDescription("Invalid session ID").asRuntimeException()
        }
        return SessionId(value)
    }

    private fun requireSessionIds(
        values: List<String>,
        max: Int,
    ): List<SessionId> {
        if (values.size !in 1..max || values.size != values.toSet().size || !values.all(::isValidSessionId)) {
            throw Status.INVALID_ARGUMENT.withDescription("Provide 1 to $max distinct session IDs").asRuntimeException()
        }
        return values.map(::SessionId)
    }

    private fun requireUserId(
        value: String,
    ): UserId {
        return runCatching {
            UserId.parse(value)
        }
            .getOrElse { error ->
                if (error !is ApiException) {
                    throw error
                }
                throw Status.INVALID_ARGUMENT.withDescription("Invalid user ID").asRuntimeException()
            }
    }

    private fun requireChatId(
        value: String,
    ): ChatId {
        return runCatching {
            ChatId.parse(value)
        }
            .getOrElse { error ->
                if (error !is ApiException) {
                    throw error
                }
                throw Status.INVALID_ARGUMENT.withDescription("Invalid chat ID").asRuntimeException()
            }
    }

    private fun <T> respond(
        observer: StreamObserver<T>,
        action: () -> T,
    ) {
        val response = runCatching {
            database.onGrpc(action)
        }
            .getOrElse { error ->
                val status = when (error) {
                    is StatusRuntimeException -> error
                    is Exception -> Status.UNAVAILABLE.withDescription("Authorization store unavailable").asRuntimeException()
                    else -> throw error
                }
                observer.onError(status)
                return
            }
        observer.onNext(response)
        observer.onCompleted()
    }
}
