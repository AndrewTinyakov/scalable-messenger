# Account read progress and mutable history

Status: accepted.

Record human read progress as an account-wide prefix independent of device recovery. Store first acceptance times in ranges by message creation day to avoid per-message receipts and bound retention when sequence and creation time diverge. Acceptance includes client batching delay. [Read service tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/read/service/ReadServiceTests.kt)

Coalesce shared read notifications so other readers can commit independently. A rollback can delay the shared hint. Pending work survives, and a connected client with the chat selected also reconciles through its periodic state check.

Keep message positions stable through edits and deletions. A bodyless change log supports incremental repair, and certified history intervals let devices cross deleted or hidden gaps. Below the retention floor, reconcile against authoritative viewer-specific snapshots. [Recovery tests](../../client/src/entities/message/recoveryState.test.ts)

Separate visibility denial from physical purge for large shared deletions. Keep bodyless request results after purge so retries cannot recreate content. [Scoped deletion tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/deletion/service/ScopedDeletionTests.kt)
