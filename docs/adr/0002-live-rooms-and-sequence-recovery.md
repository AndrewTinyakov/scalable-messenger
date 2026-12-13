# Live Redis rooms with SQL sequence recovery

Status: accepted.

Publish live room events through Redis sharded Pub/Sub and treat them as hints. SQL is authoritative for viewer-specific recovery and certified gaps. Retain bodyless recovery hints and outbox references so deleted content does not survive in application replay. Publication can repeat after a crash, and a publisher that hydrated before deletion can still emit that snapshot in flight. Packets, client memory, queued commands, backups and WAL are outside application-store purge. [Room publication tests](../../kotlin/outbox-publisher/src/test/kotlin/com/andrewtinyakov/messenger/infrastructure/redis/RoomEventPublisherIntegrationTests.kt)

In the [distributed delivery experiment](0010-distributed-delivery.md), the Redis script checks the bucket lease deadline and keeps event IDs for the retained replay window. A group's stream records its last shared publication order across read hints. A repeated delivery can still arrive after eviction or failover. [Body protection](0011-message-protection.md) covers live events and previews while allowing gateways to decode them for authorized devices.

Scope sequences to shared chat changes, an account's private changes within a chat, and its directory. Gaps identify what needs repair without refetching every chat or exposing private changes, such as personal pins, to other members. Selected-chat polling accounted for 57% of requests in the 1,000-user load profile before this. Reusing the chat sequence for messages admits holes and can reveal the number of intervening shared events. A separate dense message sequence and event log would add storage, cleanup and another recovery interface. [Chat sequence tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/chat/service/ChatSequenceTests.kt)

A connected client also checks the selected chat periodically to catch a missed final event during a quiet period. Acknowledging every hint would add gateway state for changes that can be coalesced or superseded. An exact receipt retires a pending saved frame without advancing recovery. If a pending frame times out, reconnect so the device can recover on any gateway. [Acknowledgement tests](../../ws/internal/socket/ack_test.go)

A session revocation travels through the outbox so live sockets close promptly. The gateway also revalidates sessions in jittered batches as a backstop for lost or delayed events. The API can cache revalidation; a revocation fences the cache before it commits. [Session validation](0008-session-validation-cache.md)
