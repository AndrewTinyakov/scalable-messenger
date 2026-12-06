# Stable message positions with scoped deletion

Status: accepted.

Keep message positions stable through edits and deletions. A bodyless change log supports incremental repair, and certified history intervals let devices cross deleted or hidden gaps. Below the retention floor, reconcile against authoritative viewer-specific snapshots. [Recovery tests](../../client/src/entities/message/recoveryState.test.ts)

Separate visibility denial from physical purge for large shared deletions. Keep bodyless request results after purge so retries cannot recreate content. [Scoped deletion tests](../../kotlin/api/src/test/kotlin/com/andrewtinyakov/messenger/deletion/service/ScopedDeletionTests.kt)
