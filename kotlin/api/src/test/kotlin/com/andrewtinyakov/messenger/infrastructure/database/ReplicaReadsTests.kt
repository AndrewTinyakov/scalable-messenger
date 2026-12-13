package com.andrewtinyakov.messenger.infrastructure.database

import com.andrewtinyakov.messenger.ApiApplication
import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.service.UserSearchService
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.service.ChatMembershipService
import com.andrewtinyakov.messenger.chat.service.ChatService
import com.andrewtinyakov.messenger.deletion.model.DeletionScope
import com.andrewtinyakov.messenger.deletion.service.DeletionService
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.MESSAGES
import com.andrewtinyakov.messenger.infrastructure.database.generated.Tables.USERS
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.RequestId
import com.andrewtinyakov.messenger.message.service.MessageHistoryService
import com.andrewtinyakov.messenger.message.service.MessageMutationService
import com.andrewtinyakov.messenger.message.service.MessageSendService
import com.andrewtinyakov.messenger.shared.id.newId
import com.andrewtinyakov.messenger.shared.web.ApiException
import io.micrometer.core.instrument.MeterRegistry
import org.jooq.DSLContext
import org.jooq.SQLDialect
import org.jooq.impl.DSL
import org.jooq.impl.SQLDataType.BOOLEAN
import org.jooq.impl.SQLDataType.INTEGER
import org.jooq.impl.SQLDataType.OTHER
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.dao.PessimisticLockingFailureException
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.transaction.support.TransactionTemplate
import org.testcontainers.containers.GenericContainer
import org.testcontainers.containers.PostgreSQLContainer
import org.testcontainers.containers.wait.strategy.Wait
import org.testcontainers.images.builder.Transferable
import java.sql.DriverManager
import java.sql.SQLException
import java.time.Duration
import java.time.OffsetDateTime

@SpringBootTest(
    classes = [ApiApplication::class],
    properties = [
        "messenger.grpc.enabled=false",
        "spring.rabbitmq.dynamic=false",
        "spring.rabbitmq.listener.simple.auto-startup=false",
        "messenger.database.replica.max-staleness=1s",
        "messenger.database.replica.check-interval=1h",
    ],
)
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class ReplicaReadsTests {
    @Autowired private lateinit var reads: ReadTransactions

    @Autowired private lateinit var lag: ReplicaLagMonitor

    @Autowired private lateinit var tx: TransactionTemplate

    @Autowired private lateinit var db: DSLContext

    @Autowired private lateinit var registry: MeterRegistry

    @Autowired private lateinit var userSearch: UserSearchService

    private val probeTable = DSL.table(DSL.name("replica_probe"))
    private val probeId = DSL.field(DSL.name("id"), INTEGER)

    @BeforeEach
    fun createTable() {
        tx.execute {
            db.createTableIfNotExists(probeTable).column(probeId).constraints(DSL.primaryKey(probeId)).execute()
        }
        awaitHealthy()
    }

    @AfterEach
    fun resumeReplay() {
        replicaAdmin("pg_wal_replay_resume")
    }

    @Test
    fun `replica reads run on the standby and primary reads on the primary`() {
        assertEquals(
            true,
            reads.replica(snapshot = true) {
                recovering()
            },
        )
        assertEquals(
            false,
            reads.primary {
                recovering()
            },
        )
        assertEquals(
            false,
            reads.primaryStatement {
                recovering()
            },
        )
    }

    @Test
    fun `a healthy sample expires once the staleness limit passes without a newer check`() {
        assertTrue(lag.healthy)
        replicaAdmin("pg_wal_replay_pause")

        Thread.sleep(1_100)

        assertFalse(lag.healthy)
        assertNull(
            reads.replica {
                recovering()
            },
        )
    }

    @Test
    fun `a replica read admitted before the deadline is discarded when it finishes after it`() {
        assertTrue(lag.healthy)
        val expired = registry.counter("messenger.database.replica.reads", "outcome", ReplicaReadOutcome.EXPIRED.metricValue).count()
        var refreshedHealthy = false

        val result = reads.replica {
            Thread.sleep(1_100)
            repeat(20) {
                if (!refreshedHealthy) {
                    lag.check()
                    refreshedHealthy = lag.healthy
                    Thread.sleep(25)
                }
            }
            recovering()
        }

        assertTrue(refreshedHealthy)
        assertNull(result)
        assertEquals(
            expired + 1,
            registry.counter("messenger.database.replica.reads", "outcome", ReplicaReadOutcome.EXPIRED.metricValue).count(),
        )
    }

    @Test
    fun `a replica page expires while the primary validates it`() {
        val expired = registry.counter("messenger.database.replica.reads", "outcome", ReplicaReadOutcome.EXPIRED.metricValue)
        val before = expired.count()
        val result = reads.replica(
            validateOnPrimary = {
                assertFalse(
                    reads.primaryStatement {
                        recovering()
                    },
                )
                Thread.sleep(1_100)
                true
            },
        ) {
            recovering()
        }
        assertNull(result)
        assertEquals(before + 1, expired.count())
    }

    @Test
    fun `user search is served by a healthy replica`() {
        val served = registry.counter("messenger.database.replica.reads", "outcome", ReplicaReadOutcome.SERVED.metricValue).count()

        userSearch.search("replica-search")

        assertEquals(
            served + 1,
            registry.counter("messenger.database.replica.reads", "outcome", ReplicaReadOutcome.SERVED.metricValue).count(),
        )
    }

    @Test
    fun `a serialization failure restarts the entire read snapshot only once`() {
        var attempts = 0
        val result = reads.primary(snapshot = true) {
            attempts++
            assertFalse(recovering())
            if (attempts == 1) {
                throw PessimisticLockingFailureException("restart read", SQLException("restart", "40001"))
            }
            attempts
        }
        assertEquals(2, result)

        attempts = 0
        assertThrows(PessimisticLockingFailureException::class.java) {
            reads.primary<Unit>(snapshot = true) {
                attempts++
                throw PessimisticLockingFailureException("restart read", SQLException("restart", "40001"))
            }
        }
        assertEquals(2, attempts)
    }

    @Test
    fun `older history validates the replica snapshot against current edits and membership`(
        @Autowired chats: ChatService,
        @Autowired sends: MessageSendService,
        @Autowired history: MessageHistoryService,
        @Autowired mutations: MessageMutationService,
        @Autowired membership: ChatMembershipService,
        @Autowired deletion: DeletionService,
    ) {
        val owner = UserId(newId())
        val reader = UserId(newId())
        val other = UserId(newId())
        db.insertInto(USERS, USERS.ID, USERS.USERNAME, USERS.PASSWORD_HASH)
            .values(owner.value, owner.value, "x")
            .values(reader.value, reader.value, "x")
            .values(other.value, other.value, "x")
            .execute()
        val chat = ChatId(chats.createGroup(owner, "History", listOf(reader, other)).id)
        for (body in listOf("original", "recent")) {
            sends.process(
                SendMessageCommandV1(
                    version = 1,
                    chatId = chat.value,
                    recipientId = null,
                    requestId = newId(),
                    senderId = owner.value,
                    body = body,
                    sentAt = OffsetDateTime.now(),
                ),
            )
        }
        awaitHealthy {
            db.fetchCount(MESSAGES, MESSAGES.CHAT_ID.eq(chat.value)) == 2
        }

        fun older() = history.messages(chat, reader, afterSeq = null, beforeSeq = 2, limit = 10).messages.single()

        fun count(
            outcome: ReplicaReadOutcome,
        ) = registry.counter("messenger.database.replica.reads", "outcome", outcome.metricValue).count()

        val served = count(ReplicaReadOutcome.SERVED)
        history.messages(chat, reader, afterSeq = null, beforeSeq = null, limit = 10)
        history.messages(chat, reader, afterSeq = 0, beforeSeq = null, limit = 10)
        assertEquals(served, count(ReplicaReadOutcome.SERVED))
        lag.check()
        val original = older()
        assertEquals("original", original.body)
        assertEquals(served + 1, count(ReplicaReadOutcome.SERVED))

        replicaAdmin("pg_wal_replay_pause")
        lag.check()
        val invalidated = count(ReplicaReadOutcome.INVALIDATED)
        deletion.deleteMessages(chat, other, RequestId(newId()), DeletionScope.SELF, listOf(MessageId(original.id)))
        assertTrue(history.messages(chat, other, afterSeq = null, beforeSeq = 2, limit = 10).messages.isEmpty())
        assertEquals(invalidated + 1, count(ReplicaReadOutcome.INVALIDATED))

        mutations.edit(chat, owner, MessageId(original.id), "edited", 1)
        assertEquals("edited", older().body)
        assertEquals(invalidated + 2, count(ReplicaReadOutcome.INVALIDATED))

        membership.removeMember(chat, owner, reader)
        assertThrows(ApiException::class.java) {
            older()
        }
    }

    @Test
    fun `a stale replica result falls back to the primary`() {
        replicaAdmin("pg_wal_replay_pause")
        tx.execute {
            db.insertInto(probeTable, probeId).values(1).execute()
        }

        val fromReplica = reads.replica {
            probe(1)
                .takeIf {
                    it
                }
        }
        val result = fromReplica ?: reads.primaryStatement {
            probe(1)
        }

        assertNull(fromReplica)
        assertTrue(result)
    }

    @Test
    fun `a replica whose replayed heartbeat is older than the staleness limit is skipped without a query`() {
        replicaAdmin("pg_wal_replay_pause")
        lag.check()
        Thread.sleep(1_200)
        lag.check()

        assertFalse(lag.healthy)
        assertTrue(lag.staleness!! > Duration.ofSeconds(1), lag.staleness.toString())
        assertTrue(registry.get("messenger.database.replica.staleness").gauge().value() > 1.0)
        assertNull(
            reads.replica {
                recovering()
            },
        )

        replicaAdmin("pg_wal_replay_resume")
        awaitHealthy()
        assertTrue(lag.staleness!! < Duration.ofSeconds(1), lag.staleness.toString())
    }

    private fun recovering(): Boolean = db.fetchValue(postgresFunction("pg_is_in_recovery", BOOLEAN))!!

    private fun probe(
        id: Int,
    ): Boolean = db.fetchExists(db.selectOne().from(probeTable).where(probeId.eq(id)))

    private fun awaitHealthy(
        ready: () -> Boolean = { true },
    ) {
        val tableExists = DSL.field(postgresFunction("to_regclass", OTHER, DSL.`val`(probeTable.name)).isNotNull)
        val deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos()
        while (true) {
            lag.check()
            if (lag.healthy && reads.replica {
                    db.fetchValue(tableExists) == true && ready()
                } == true
            ) {
                return
            }
            check(System.nanoTime() < deadline) {
                "Replica did not catch up"
            }
            Thread.sleep(100)
        }
    }

    private fun replicaAdmin(
        function: String,
    ) {
        DriverManager.getConnection(replicaUrl(), databaseUser, databasePassword)
            .use { connection ->
                DSL.using(connection, SQLDialect.POSTGRES).select(postgresFunction(function, OTHER)).execute()
            }
    }

    companion object {
        private val externalPrimaryUrl = System.getenv("MESSENGER_TEST_DATABASE_URL")
        private val externalReplicaUrl = System.getenv("MESSENGER_TEST_REPLICA_DATABASE_URL")
        private val databaseUser = System.getenv("MESSENGER_TEST_DATABASE_USER") ?: "messenger"
        private val databasePassword = System.getenv("MESSENGER_TEST_DATABASE_PASSWORD") ?: "messenger"
        private val primary by lazy {
            PostgreSQLContainer<Nothing>("postgres:19-alpine")
                .apply {
                    withDatabaseName("messenger")
                    withUsername(databaseUser)
                    withPassword(databasePassword)
                    withCommand("postgres", "-c", "wal_level=replica", "-c", "max_wal_senders=4", "-c", "fsync=off")
                    withCopyToContainer(
                        Transferable.of("echo 'host replication all all trust' >> \"\$PGDATA/pg_hba.conf\"\n"),
                        "/docker-entrypoint-initdb.d/replication.sh",
                    )
                    start()
                }
        }

        private val replica by lazy {
            GenericContainer<Nothing>("postgres:19-alpine")
                .apply {
                    withExposedPorts(5432)
                    withEnv("PGPASSWORD", databasePassword)
                    val script =
                        """
                        set -e
                        install -d -o postgres -g postgres -m 0700 /var/lib/postgresql/replica
                        gosu postgres pg_basebackup -d 'host=${primaryAddress()} user=$databaseUser application_name=replica' -D /var/lib/postgresql/replica -R -X stream
                        exec gosu postgres postgres -D /var/lib/postgresql/replica -c hot_standby=on -c listen_addresses='*'
                        """.trimIndent()
                    withCreateContainerCmdModifier {
                        it.withEntrypoint("sh", "-c", script)
                    }
                    waitingFor(Wait.forLogMessage(".*ready to accept read-only connections.*", 1).withStartupTimeout(Duration.ofMinutes(2)))
                    dependsOn(primary)
                    start()
                }
        }

        private fun primaryAddress(): String = primary.containerInfo.networkSettings.networks.values.first().ipAddress!!

        private fun replicaUrl() = externalReplicaUrl ?: "jdbc:postgresql://${replica.host}:${replica.getMappedPort(5432)}/messenger"

        @JvmStatic
        @DynamicPropertySource
        fun properties(
            registry: DynamicPropertyRegistry,
        ) {
            require((externalPrimaryUrl == null) == (externalReplicaUrl == null)) {
                "Provide both primary and replica JDBC URLs for external integration tests"
            }
            registry.add("spring.datasource.url") {
                externalPrimaryUrl ?: primary.jdbcUrl
            }
            registry.add("spring.datasource.username") {
                databaseUser
            }
            registry.add("spring.datasource.password") {
                databasePassword
            }
            registry.add("messenger.database.replica.url", ::replicaUrl)
        }
    }
}
