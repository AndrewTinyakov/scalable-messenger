# Account-wide read progress

Status: accepted.

Record human read progress as an account-wide prefix independent of device recovery. Store first acceptance times in ranges by message creation day to avoid per-message receipts and bound retention when sequence and creation time diverge. Acceptance includes client batching delay. [Read service tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/read/service/ReadServiceTests.kt)

Keep other members' read receipts off the chat sequence so they do not compete with sends for the chat lock. Coalesce shared read notifications so readers can commit independently. A rollback can delay the shared hint. Pending work survives, and a connected client with the chat selected also reconciles through its periodic state check.
