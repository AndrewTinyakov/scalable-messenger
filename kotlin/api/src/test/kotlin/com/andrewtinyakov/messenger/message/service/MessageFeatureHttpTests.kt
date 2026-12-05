package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.ApiApplication
import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.service.AuthenticationService
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGE_CHANGES
import com.andrewtinyakov.messenger.shared.MessengerIntegrationTest
import com.andrewtinyakov.messenger.shared.id.newId
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import tools.jackson.databind.ObjectMapper
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.time.OffsetDateTime

@SpringBootTest(
    classes = [ApiApplication::class],
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = ["messenger.grpc.enabled=false", "spring.rabbitmq.dynamic=false", "spring.rabbitmq.listener.simple.auto-startup=false"],
)
class MessageFeatureHttpTests
    @Autowired
    constructor(
        @Value($$"${local.server.port}") private val port: Int,
        private val authentication: AuthenticationService,
        private val chats: ChatService,
        private val sends: MessageSendService,
        private val retention: MessageChangeRetentionService,
        private val mapper: ObjectMapper,
    ) : MessengerIntegrationTest() {
        private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build()

        @Test
        fun `HTTP edit delete around and changes expose explicit nullable versioned state`() {
            val owner = account()
            val member = account()
            val chat = chats.createGroup(UserId(owner.first), "HTTP mutations", listOf(member.first).map(::UserId)).id
            sends.process(command(owner.first, newId(), "original", chat = chat))
            val initial = mapper.readTree(request("/$chat/messages", owner.second).body())
            val target = initial.path("messages").first()
            val id = target.path("id").stringValue()
            for (field in listOf(
                "editedAt",
                "deletedAt",
                "replyToMessageId",
                "replySenderId",
                "replyBody",
                "replyDeleted",
                "replyVersion",
            )) {
                assertTrue(target.has(field), field)
                assertTrue(target.path(field).isNull, field)
            }
            assertEquals("1", initial.path("snapshotSequence").stringValue())
            assertFalse(initial.has("mutationRevision"))
            assertEquals("1", target.path("messageVersion").stringValue())
            assertEquals(
                403,
                request("/$chat/messages/$id", member.second, "PATCH", """{"body":"wrong","expectedVersion":"1"}""").statusCode(),
            )
            val edited = request("/$chat/messages/$id", owner.second, "PATCH", """{"body":"edited","expectedVersion":"1"}""")
            assertEquals(200, edited.statusCode(), edited.body())
            assertEquals("2", mapper.readTree(edited.body()).path("messageVersion").stringValue())
            assertEquals(
                409,
                request("/$chat/messages/$id", owner.second, "PATCH", """{"body":"stale","expectedVersion":"1"}""").statusCode(),
            )
            assertEquals(
                400,
                request("/$chat/messages/$id", owner.second, "PATCH", """{"body":"bad version","expectedVersion":2}""").statusCode(),
            )
            assertEquals(400, request("/$chat/messages/$id", owner.second, "PATCH", """{"body":123,"expectedVersion":"2"}""").statusCode())
            assertEquals(400, request("/$chat/messages/$id", owner.second, "PATCH", """{"body":null,"expectedVersion":"2"}""").statusCode())
            val around = request("/$chat/messages/around?messageId=$id&limit=1", member.second)
            assertEquals(200, around.statusCode(), around.body())
            assertEquals(id, mapper.readTree(around.body()).path("anchorMessageId").stringValue())
            val deleted = request("/$chat/messages/$id?expectedVersion=2", owner.second, "DELETE")
            assertEquals(200, deleted.statusCode(), deleted.body())
            assertEquals("", mapper.readTree(deleted.body()).path("body").stringValue())
            assertEquals("3", mapper.readTree(deleted.body()).path("messageVersion").stringValue())
            val changes = request("/$chat/messages/changes?afterSeq=0&limit=1", member.second)
            assertEquals(200, changes.statusCode(), changes.body())
            val page = mapper.readTree(changes.body())
            assertEquals("3", page.path("lastSeq").stringValue())
            assertEquals("2", page.path("nextSeq").stringValue())
            assertEquals("2", page.path("changes").first().path("seq").stringValue())
            assertEquals("REMOVED", page.path("changes").first().path("kind").stringValue())
            assertTrue(page.path("changes").first().path("message").isNull)
            assertEquals(204, request("/$chat", owner.second, "DELETE").statusCode())
            assertEquals(404, request("/$chat/messages", member.second).statusCode())
            assertEquals(404, request("/$chat/messages/changes?afterSeq=0", member.second).statusCode())
            assertEquals(404, request("/$chat/messages/around?messageId=$id", member.second).statusCode())
        }

        @Test
        fun `HTTP edit with an embedded NUL fails field validation and writes no version or chat sequence`() {
            val owner = account()
            val chat = chats.createGroup(UserId(owner.first), "HTTP NUL edit", listOf(UserId(account().first))).id
            sends.process(command(owner.first, newId(), "original", chat = chat))
            val id = mapper.readTree(request("/$chat/messages", owner.second).body()).path("messages").first().path("id").stringValue()

            val rejected = request("/$chat/messages/$id", owner.second, "PATCH", """{"body":"bad\u0000body","expectedVersion":"1"}""")

            assertEquals(400, rejected.statusCode(), rejected.body())
            val problem = mapper.readTree(rejected.body())
            assertEquals("VALIDATION_FAILED", problem.path("code").stringValue())
            assertEquals("body", problem.path("errors").first().path("field").stringValue())
            val unchanged = mapper.readTree(request("/$chat/messages", owner.second).body())
            assertEquals("1", unchanged.path("snapshotSequence").stringValue())
            assertEquals("original", unchanged.path("messages").first().path("body").stringValue())
            assertEquals("1", unchanged.path("messages").first().path("messageVersion").stringValue())
            val edited = request("/$chat/messages/$id", owner.second, "PATCH", """{"body":"edited","expectedVersion":"1"}""")
            assertEquals(200, edited.statusCode(), edited.body())
            assertEquals("2", mapper.readTree(edited.body()).path("messageVersion").stringValue())
            assertEquals("2", mapper.readTree(request("/$chat/messages", owner.second).body()).path("snapshotSequence").stringValue())
        }

        @Test
        fun `HTTP changes page whole mutation batches and checks cursors against chat sequence`() {
            val owner = account()
            val member = account()
            val outsider = account()
            val chat = chats.createGroup(UserId(owner.first), "HTTP change cursors", listOf(UserId(member.first))).id
            val path = "/$chat/messages/changes"

            sends.process(command(owner.first, newId(), "first", chat = chat))
            val first = db.select(MESSAGES.ID).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).fetchSingle().value1()
            assertEquals(
                200,
                request("/$chat/messages/$first", owner.second, "PATCH", """{"body":"old edit","expectedVersion":"1"}""").statusCode(),
            )
            sends.process(command(owner.first, newId(), "second", chat = chat))
            val second = db.select(MESSAGES.ID).from(MESSAGES)
                .where(MESSAGES.CHAT_ID.eq(chat), MESSAGES.SEQUENCE.eq(3L)).fetchSingle().value1()
            val deletion = request(
                "/$chat/deletions",
                owner.second,
                "POST",
                """{"requestId":"${newId()}","scope":"EVERYONE","target":"MESSAGES","messageIds":["$first","$second"]}""",
            )
            assertEquals(200, deletion.statusCode(), deletion.body())
            sends.process(command(owner.first, newId(), "saved later", chat = chat))

            db.update(MESSAGE_CHANGES).set(MESSAGE_CHANGES.CHANGED_AT, OffsetDateTime.now().minusDays(8))
                .where(MESSAGE_CHANGES.CHAT_ID.eq(chat), MESSAGE_CHANGES.SEQ.eq(2L)).execute()
            retention.pruneExpiredChanges()

            val atFloor = request("$path?afterSeq=2&limit=1", member.second)
            assertEquals(200, atFloor.statusCode(), atFloor.body())
            val page = mapper.readTree(atFloor.body())
            assertEquals("5", page.path("lastSeq").stringValue())
            assertEquals("5", page.path("snapshotSequence").stringValue())
            assertEquals("4", page.path("nextSeq").stringValue())
            assertEquals("4", page.path("mutationSeq").stringValue())
            assertFalse(page.path("resetRequired").booleanValue())
            val changes = page.path("changes").toList()
            assertEquals(
                listOf(first, second),
                changes.map {
                    it.path("messageId").stringValue()
                },
            )
            assertEquals(
                listOf("4", "4"),
                changes.map {
                    it.path("seq").stringValue()
                },
            )
            assertEquals(
                listOf("REMOVED", "REMOVED"),
                changes.map {
                    it.path("kind").stringValue()
                },
            )

            for ((after, resetRequired) in listOf(1 to true, 4 to false, 5 to false, 6 to true)) {
                val response = request("$path?afterSeq=$after&limit=1", member.second)
                assertEquals(200, response.statusCode(), response.body())
                val terminal = mapper.readTree(response.body())
                assertEquals("5", terminal.path("lastSeq").stringValue(), "afterSeq=$after")
                assertEquals("5", terminal.path("nextSeq").stringValue(), "afterSeq=$after")
                assertEquals("4", terminal.path("mutationSeq").stringValue(), "afterSeq=$after")
                assertEquals(resetRequired, terminal.path("resetRequired").booleanValue(), "afterSeq=$after")
                val terminalChanges = terminal.path("changes")
                assertTrue(terminalChanges.isArray, "afterSeq=$after")
                assertEquals(0, terminalChanges.size(), "afterSeq=$after")
            }

            assertEquals(404, request("$path?afterSeq=2", outsider.second).statusCode())
            assertEquals(204, request("/$chat/members/${member.first}", owner.second, "DELETE").statusCode())
            assertEquals(404, request("$path?afterSeq=2", member.second).statusCode())
        }

        @Test
        fun `HTTP mutation routes require sessions and reject malformed identifiers`() {
            val owner = account()
            val member = account()
            val chat = chats.createGroup(UserId(owner.first), "HTTP auth", listOf(member.first).map(::UserId)).id
            sends.process(command(owner.first, newId(), "text", chat = chat))
            val id = db.select(MESSAGES.ID).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).fetchSingle().value1()
            assertEquals(401, request("/$chat/messages/$id?expectedVersion=1", null, "DELETE").statusCode())
            assertEquals(400, request("/$chat/messages/invalid?expectedVersion=1", owner.second, "DELETE").statusCode())
            assertEquals(400, request("/$chat/messages/$id?expectedVersion=01", owner.second, "DELETE").statusCode())
            assertEquals(400, request("/$chat/messages/around?messageId=$id&limit=101", owner.second).statusCode())
            assertEquals(400, request("/$chat/messages/changes?afterSeq=01", owner.second).statusCode())
        }

        @Test
        fun `HTTP history pin and read routes require canonical decimal sequences`() {
            val owner = account()
            val member = account()
            val chat = chats.createGroup(UserId(owner.first), "HTTP sequences", listOf(UserId(member.first))).id
            sends.process(command(owner.first, newId(), "text", chat = chat))
            for (invalid in listOf("+1", "01", "-1", " 1", "1 ", "9223372036854775808")) {
                val value = URLEncoder.encode(invalid, StandardCharsets.UTF_8)
                for (path in listOf(
                    "messages?afterSeq=$value",
                    "messages?beforeSeq=$value",
                    "messages/around?anchorSequence=$value",
                    "messages/changes?afterSeq=$value",
                    "pins?beforeSequence=$value",
                )) {
                    assertInvalidSequence(request("/$chat/$path", owner.second), path)
                }
                assertInvalidSequence(request("/$chat/reads", owner.second, "POST", """{"throughSequence":"$invalid"}"""), invalid)
            }
            assertInvalidSequence(request("/$chat/messages?beforeSeq=0", owner.second), "beforeSeq=0")
            assertInvalidSequence(request("/$chat/messages/around?anchorSequence=0", owner.second), "anchorSequence=0")
            assertInvalidSequence(request("/$chat/messages?afterSeq=0&beforeSeq=1", owner.second), "both cursors")
            assertInvalidSequence(request("/$chat/messages?afterSeq=2", owner.second), "afterSeq beyond history")
            assertEquals(200, request("/$chat/messages?afterSeq=0", owner.second).statusCode())
            assertEquals(200, request("/$chat/messages?beforeSeq=1", owner.second).statusCode())
        }

        @Test
        fun `HTTP scoped deletion resolves account visibility and returns durable operation status`() {
            val owner = account()
            val member = account()
            val chat = chats.createGroup(UserId(owner.first), "HTTP scoped deletion", listOf(member.first).map(::UserId)).id
            sends.process(command(owner.first, newId(), "private hide", chat = chat))
            val target = db.select(MESSAGES.ID).from(MESSAGES).where(MESSAGES.CHAT_ID.eq(chat)).fetchSingle().value1()
            val requestId = newId()
            val accepted =
                request(
                    "/$chat/deletions",
                    member.second,
                    "POST",
                    """{"requestId":"$requestId","scope":"SELF","target":"MESSAGES","messageIds":["$target"]}""",
                )
            assertEquals(200, accepted.statusCode(), accepted.body())
            val operation = mapper.readTree(accepted.body())
            assertEquals(requestId, operation.path("operationId").stringValue())
            assertEquals("COMPLETED", operation.path("state").stringValue())
            assertEquals("1", operation.path("visibilitySeq").stringValue())
            assertEquals("1", operation.path("seq").stringValue())
            val resolved = request("/$chat/messages/resolve", member.second, "POST", """{"messageIds":["$target"]}""")
            assertEquals(200, resolved.statusCode(), resolved.body())
            assertEquals(0, mapper.readTree(resolved.body()).path("messages").size())
            val visibility = mapper.readTree(request("/$chat/visibility", member.second).body())
            assertEquals("1", visibility.path("snapshotSequence").stringValue())
            assertEquals("1", visibility.path("visibilitySeq").stringValue())
            assertEquals(200, request("/$chat/deletions/$requestId", member.second).statusCode())
            assertEquals(404, request("/$chat/deletions/$requestId", owner.second).statusCode())
            assertEquals(
                409,
                request(
                    "/$chat/deletions",
                    member.second,
                    "POST",
                    """{"requestId":"$requestId","scope":"SELF","target":"CHAT"}""",
                ).statusCode(),
            )
            assertEquals(
                400,
                request(
                    "/$chat/deletions",
                    member.second,
                    "POST",
                    """{"requestId":"${newId()}","scope":"SELF","target":"MESSAGES","messageIds":[12345678901234567890123456]}""",
                ).statusCode(),
            )
            assertEquals(401, request("/$chat/visibility", null).statusCode())
        }

        private fun account(): Pair<String, String> {
            val registered = authentication.register("mutations_${newId()}", "long-demo-password")
            return registered.user.id.value to "__Host-messenger_session=${registered.token.value}"
        }

        private fun assertInvalidSequence(
            response: HttpResponse<String>,
            case: String,
        ) {
            assertEquals(400, response.statusCode(), case)
            assertEquals("VALIDATION_FAILED", mapper.readTree(response.body()).path("code").stringValue(), case)
        }

        private fun request(
            path: String,
            cookie: String?,
            method: String = "GET",
            body: String = "",
        ): HttpResponse<String> {
            val request = HttpRequest.newBuilder(URI.create("http://localhost:$port/api/v1/chats$path"))
                .timeout(Duration.ofSeconds(10))
            cookie?.let {
                request.header("Cookie", it)
            }
            if (method != "GET") {
                request.header("Content-Type", "application/json").header("Origin", "http://localhost:5173")
                    .header("X-Messenger-CSRF", "1")
            }
            return http.send(
                request.method(method, HttpRequest.BodyPublishers.ofString(body)).build(),
                HttpResponse.BodyHandlers.ofString(),
            )
        }
    }
