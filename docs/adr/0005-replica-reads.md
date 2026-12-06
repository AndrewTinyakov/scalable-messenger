# Replica reads behind a sequence freshness floor

Status: accepted.

Use the client's highest known sequences as a freshness floor. An eligible replica can serve state when it meets that floor. Otherwise read the primary. A client that has not learned of a removal can still read stale state on a lagging replica. Gateway authorization, sessions, send status and request deduplication, the outbox publisher and reads inside writes stay on the primary because they must reflect current state. [Replica read tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/infrastructure/database/ReplicaReadsTests.kt)

Sequence tokens travel with the data across failover. WAL tokens would require a post-commit sample and timeline handling. A fixed primary stickiness window spends primary capacity and can expire before a lagging replica catches up. Routing every freshness-sensitive read to the primary would leave little work for replicas.

Use one snapshot for the membership check and state counters. The primary can do this in one statement, avoiding an extra commit round trip through PgBouncer. Set isolation within multi-statement snapshot transactions so it cannot leak across pooled sessions. Flyway and the outbox listener connect directly because they need a session.
