package com.andrewtinyakov.messenger.ws.grpc

import com.andrewtinyakov.messenger.auth.service.AuthenticationService
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.service.ChatMembershipService
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeChannelsRequest
import com.andrewtinyakov.messenger.generated.grpc.AuthorizeChannelsResponse
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHATS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.CHAT_MEMBERS
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.SEND_REQUESTS
import com.andrewtinyakov.messenger.message.service.MessageSendService
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import io.grpc.Status
import org.jooq.impl.DSL
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired

class ChannelAuthorizationTests
    @Autowired
    constructor(
        private val authorization: ChatAuthorizationGrpcService,
        private val authentication: AuthenticationService,
        private val chats: ChatService,
        private val sends: MessageSendService,
        private val memberships: ChatMembershipService,
    ) : MessengerIntegrationTest() {
        @Test
        fun `latest channels authorize readable groups only`() {
            val viewer = credentials()
            val member = credentials()
            val stranger = credentials()
            val group = chats.createGroup(viewer.session.userId, "Latest", listOf(member.session.userId))
            val foreign = chats.createGroup(stranger.session.userId, "Foreign", listOf(member.session.userId))
            val request = newId()
            sends.process(command(viewer.session.userId.value, request, "Direct", recipient = member.session.userId.value))
            val direct = db.fetchValue(
                SEND_REQUESTS.CHAT_ID,
                SEND_REQUESTS.SENDER_ID.eq(viewer.session.userId.value).and(SEND_REQUESTS.REQUEST_ID.eq(request)),
            )!!
            val channels = listOf(group.id, foreign.id, direct, newId()).map(::groupChannel) + "user:${group.id}:latest"

            assertEquals(listOf(groupChannel(group.id)), authorize(viewer.session.sessionId.value, channels))

            memberships.removeMember(ChatId(group.id), viewer.session.userId, member.session.userId)
            assertEquals(emptyList<String>(), authorize(member.session.sessionId.value, listOf(groupChannel(group.id))))
            db.update(CHAT_MEMBERS).set(CHAT_MEMBERS.HIDDEN_THROUGH_SEQUENCE, Long.MAX_VALUE)
                .where(CHAT_MEMBERS.CHAT_ID.eq(group.id), CHAT_MEMBERS.USER_ID.eq(viewer.session.userId.value)).execute()
            assertEquals(emptyList<String>(), authorize(viewer.session.sessionId.value, listOf(groupChannel(group.id))))
            db.update(CHAT_MEMBERS).setNull(CHAT_MEMBERS.HIDDEN_THROUGH_SEQUENCE)
                .where(CHAT_MEMBERS.CHAT_ID.eq(group.id), CHAT_MEMBERS.USER_ID.eq(viewer.session.userId.value)).execute()
            db.update(CHATS).set(CHATS.DELETED_AT, DSL.currentOffsetDateTime()).where(CHATS.ID.eq(group.id)).execute()
            assertEquals(emptyList<String>(), authorize(viewer.session.sessionId.value, listOf(groupChannel(group.id))))
        }

        @Test
        fun `latest channel requests need a live session and bounded distinct channels`() {
            val viewer = credentials()
            val channel = groupChannel(newId())
            assertStatus(Status.Code.INVALID_ARGUMENT, viewer.session.sessionId.value, listOf(channel, channel))
            assertStatus(Status.Code.INVALID_ARGUMENT, viewer.session.sessionId.value, listOf("group:${newId()}:live"))
            assertStatus(
                Status.Code.INVALID_ARGUMENT,
                viewer.session.sessionId.value,
                List(101) {
                    groupChannel(newId())
                },
            )
            authentication.logout(viewer.token)
            assertStatus(Status.Code.UNAUTHENTICATED, viewer.session.sessionId.value, listOf(channel))
        }

        private fun credentials() = authentication.register("latest_${newId().lowercase()}", "test-password")

        private fun groupChannel(
            chatId: String,
        ) = "group:$chatId:latest"

        private fun call(
            session: String,
            channels: List<String>,
        ) = RecordingObserver<AuthorizeChannelsResponse>()
            .also {
                authorization.authorizeChannels(
                    AuthorizeChannelsRequest.newBuilder().setSessionId(session).addAllChannels(channels).build(),
                    it,
                )
            }

        private fun authorize(
            session: String,
            channels: List<String>,
        ) = call(session, channels).require().authorizedChannelsList

        private fun assertStatus(
            code: Status.Code,
            session: String,
            channels: List<String>,
        ) {
            assertEquals(code, Status.fromThrowable(requireNotNull(call(session, channels).error)).code)
        }
    }
