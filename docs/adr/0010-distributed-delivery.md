# Compare YugabyteDB and PostgreSQL with the same delivery guarantees

Status: proposed.

Keep the [send transaction](0001-durable-send-pipeline.md) and [recovery protocol](0002-live-rooms-and-sequence-recovery.md). Use fresh databases on both arms. The experiment has no upgrade path for a database with existing publications or plaintext history.

YSQL hashes messages by chat ID and orders each chat by sequence. A unique message ID still supports lookup and references. Requests retain sender-wide uniqueness. The database owns tablet placement and replication. One send can still involve the chat, membership, request, message, secondary indexes and outbox on different tablets. A hot chat still serializes at the chat row. Use fresh reads for the HTTP and authorization pools and enable true read committed isolation for claims that skip locked rows. The local bootstrap translates the initial message primary key and applies migrations in version order with ysqlsh. The isolated YSQL experiment shares one runtime role across the three Kotlin services. Flyway still owns the PostgreSQL schema and jOOQ generation.

The three-node local deployment uses the YugabyteDB JDBC smart driver to spread Hikari connections over the SQL servers. Both YSQL deployments use the jOOQ YugabyteDB dialect with the same generated tables. The optional follower pool has a separate read-only JDBC URL and follows the [replica rules](0005-replica-reads.md). No session used for sends or outbox claims enables stale reads.

Each gateway and processor uses the same configured number of RabbitMQ partitions. Drain the old queues before changing that number. A change can otherwise send the same chat to two queues or strand work on retired partitions.

Hash a chat ID into one of 1,024 stable buckets. A session event uses the user room. Every publisher advertises its ID with a database expiry. Rendezvous hashing selects a preferred live publisher for each bucket. Only a successful conditional SQL lease renewal grants ownership. A takeover increments the generation. An owner stops claiming before expiry and subscribes to its leased Redis channels. The claim statement checks the current owner, generation and database expiry. Read hints and sequenced events share one per-room limit. The SQL row lease guards completion and retries. Publishers can join or leave without changing queue counts or moving message history.

After commit, the writer sends a sharded Pub/Sub hint for each changed bucket. The publisher coalesces hints by bucket and checks only the hinted buckets it owns. When the poll deadline passes it checks all its buckets, even under continuous notifications. A claim without hints also sweeps them all. SQL checks the lease against each candidate event, so a stale notification cannot confer ownership.

The local YSQL publisher uses the legacy planner on its own connections. The cost-based planner estimated zero live rows on an actively drained outbox and chose sequential scans even for deletion by ID. The legacy planner chose the primary key and pending bucket index in the local experiment. Recheck plans with a large backlog before applying that setting to an external cluster.

An owner change can delay publication through bucket expiry, the next refresh and any outstanding row lease. Keep clocks synchronized across SQL, Redis and workers. Redis rejects a publication after the lease deadline and remembers the generation within a group stream. A user stream mixes buckets, so its generations cannot be compared across events.

A global SQL identity can be cached on different writers. Use twice the shared chat sequence for ordinary group changes and the following position for a closing deletion. Read hints take no sequence and leave the watermark intact. A publisher that loses a Redis response can retry. The bounded event-ID history suppresses repeats while present. Devices still repair gaps from SQL.

Use the [comparison runbook](../../tests/realistic-load/README.md) before deciding whether to adopt the database.
