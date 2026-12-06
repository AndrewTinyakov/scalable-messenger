# Chat, member and account sequences, and replica-ready reads

Status: accepted.

Selected-chat polling accounted for 57% of requests in the 1,000-user load profile. Scope sequences to shared chat changes, an account's private changes within a chat, and its directory. Gaps identify what needs repair without refetching every chat or exposing private changes to other members. Reusing the chat sequence for messages admits holes and can reveal the number of intervening shared events. A separate dense message sequence and event log would add storage, cleanup and another recovery interface. [Chat sequence tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/chat/service/ChatSequenceTests.kt)

Sequence-bearing change events expose gaps. A connected client also checks the selected chat periodically to catch a missed final event during a quiet period. Acknowledging every hint would add gateway state for changes that can be coalesced or superseded. An exact receipt retires a pending saved frame without advancing recovery. If a pending frame times out, reconnect so the device can recover on any gateway. [Acknowledgement tests](../../ws/internal/socket/ack_test.go)

Keep other members' read receipts off the chat sequence to avoid competing with sends for the chat lock. [Read progress decision](0002-read-progress-and-mutable-history.md)

## Replica reads

Use the client's highest known sequences as a freshness floor. An eligible replica can serve state when it meets that floor. Otherwise read the primary. A client that has not learned of a removal can still read stale state on a lagging replica. Gateway authorization, sessions, send status and request deduplication, the outbox publisher and reads inside writes stay on the primary because they must reflect current state. [Replica read tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/infrastructure/database/ReplicaReadsTests.kt)

Sequence tokens travel with the data across failover. WAL tokens would require a post-commit sample and timeline handling. A fixed primary stickiness window spends primary capacity and can expire before a lagging replica catches up. Routing every freshness-sensitive read to the primary would leave little work for replicas.

Use one snapshot for the membership check and state counters. The primary can do this in one statement, avoiding an extra commit round trip through PgBouncer. Set isolation within multi-statement snapshot transactions so it cannot leak across pooled sessions. Flyway and the outbox listener connect directly because they need a session.
