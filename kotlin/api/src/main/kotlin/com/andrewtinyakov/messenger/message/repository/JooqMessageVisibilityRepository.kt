package com.andrewtinyakov.messenger.message.repository

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.CHAT_CLEARED
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.HIDDEN_CHAT
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MEMBER_CLEARED
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MUTATION_FLOOR
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.MUTATION_SEQ
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.SNAPSHOT_SEQUENCE
import com.andrewtinyakov.messenger.message.repository.VisibilitySnapshotTable.VISIBILITY_SEQ
import org.jooq.DSLContext
import org.jooq.Record
import org.springframework.stereotype.Repository

@Repository
class JooqMessageVisibilityRepository(
    private val db: DSLContext,
) : MessageVisibilityRepository {
    override fun snapshot(
        chatId: ChatId,
        userId: UserId,
    ): VisibilitySnapshot? =
        db.with(VisibilitySnapshotTable.of(chatId, userId))
            .select(VisibilitySnapshotTable.STATE)
            .from(VisibilitySnapshotTable.TABLE)
            .fetchOne()
            ?.toModel()

    private fun Record.toModel(): VisibilitySnapshot = VisibilitySnapshot(
        snapshotSequence = get(SNAPSHOT_SEQUENCE)!!,
        mutationSeq = get(MUTATION_SEQ)!!,
        mutationFloor = get(MUTATION_FLOOR)!!,
        visibilitySeq = get(VISIBILITY_SEQ)!!,
        clearedThroughSequence = get(MEMBER_CLEARED)!!,
        globalClearedThroughSequence = get(CHAT_CLEARED)!!,
        hidden = get(HIDDEN_CHAT) == true,
    )
}
