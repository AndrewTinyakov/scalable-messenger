package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.message.model.SnapshotPage
import com.andrewtinyakov.messenger.message.model.VisiblePage
import com.andrewtinyakov.messenger.message.model.visibility.VisibleHistoryRows
import com.andrewtinyakov.messenger.message.monitoring.HistoryDirection
import com.andrewtinyakov.messenger.message.monitoring.MessageMetrics
import com.andrewtinyakov.messenger.message.repository.VisibleHistoryRepository
import org.springframework.stereotype.Service

@Service
class VisibleHistoryService(
    private val visibleHistoryRepository: VisibleHistoryRepository,
    private val metrics: MessageMetrics,
) {
    fun page(
        chatId: ChatId,
        userId: UserId,
        cursor: Long?,
        ascending: Boolean,
        limit: Int,
    ): SnapshotPage? {
        val rows = visibleHistoryRepository.page(chatId, userId, cursor, ascending, limit) ?: return null
        val page = if (ascending) {
            after(rows, limit)
        } else {
            before(rows, limit)
        }
        return SnapshotPage(rows.snapshot, page)
    }

    private fun after(
        rows: VisibleHistoryRows,
        limit: Int,
    ): VisiblePage {
        val snapshotSequence = rows.snapshot.snapshotSequence
        val messages = rows.messages.take(limit)
        val cursor = if (rows.messages.size > limit) {
            messages.last().sequence
        } else {
            rows.spanEnd ?: maxOf(rows.start, rows.snapshot.floor)
        }
        if (messages.size < limit && cursor < snapshotSequence) {
            metrics.spanBudgetExhausted(HistoryDirection.AFTER)
        }
        return VisiblePage(messages, cursor, cursor < snapshotSequence, rows.start, cursor)
    }

    private fun before(
        rows: VisibleHistoryRows,
        limit: Int,
    ): VisiblePage {
        val floor = rows.snapshot.floor
        val messages = rows.messages.take(limit)
        val cursor = if (rows.messages.size > limit) {
            messages.last().sequence - 1
        } else {
            rows.spanEnd ?: rows.start
        }
        if (messages.size < limit && cursor > floor) {
            metrics.spanBudgetExhausted(HistoryDirection.BEFORE)
        }
        return VisiblePage(messages.asReversed(), cursor + 1, cursor > floor, cursor, rows.start)
    }
}
