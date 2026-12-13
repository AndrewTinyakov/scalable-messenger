package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.infrastructure.database.ReadTransactions
import com.andrewtinyakov.messenger.message.model.AnchorNeighbours
import com.andrewtinyakov.messenger.message.model.AnchorWindow
import com.andrewtinyakov.messenger.message.model.AroundRows
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.ProtectedMessage
import com.andrewtinyakov.messenger.message.model.VisiblePage
import com.andrewtinyakov.messenger.message.model.change.MessageChange
import com.andrewtinyakov.messenger.message.model.change.MessageChangeKind
import com.andrewtinyakov.messenger.message.model.change.cutChangePage
import com.andrewtinyakov.messenger.message.model.open
import com.andrewtinyakov.messenger.message.model.visibility.VisibilitySnapshot
import com.andrewtinyakov.messenger.message.monitoring.HistoryDirection
import com.andrewtinyakov.messenger.message.monitoring.MessageMetrics
import com.andrewtinyakov.messenger.message.repository.MessageChangeRepository
import com.andrewtinyakov.messenger.message.repository.MessageRepository
import com.andrewtinyakov.messenger.message.repository.MessageVisibilityRepository
import com.andrewtinyakov.messenger.message.repository.VisibleChangeRepository
import com.andrewtinyakov.messenger.message.web.payload.MessageAroundResponse
import com.andrewtinyakov.messenger.message.web.payload.MessageChangeResponse
import com.andrewtinyakov.messenger.message.web.payload.MessageChangesResponse
import com.andrewtinyakov.messenger.message.web.payload.MessageHistoryResponse
import com.andrewtinyakov.messenger.message.web.payload.MessageResolveResponse
import com.andrewtinyakov.messenger.message.web.payload.MessageVisibilityResponse
import com.andrewtinyakov.messenger.message.web.payload.toAroundResponse
import com.andrewtinyakov.messenger.message.web.payload.toChangesResponse
import com.andrewtinyakov.messenger.message.web.payload.toHistoryResponse
import com.andrewtinyakov.messenger.message.web.payload.toResolveResponse
import com.andrewtinyakov.messenger.message.web.payload.toResponse
import com.andrewtinyakov.messenger.message.web.payload.toVisibilityResponse
import com.andrewtinyakov.messenger.shared.crypto.MessageProtection
import com.andrewtinyakov.messenger.shared.web.MAX_PAGE_SIZE
import com.andrewtinyakov.messenger.shared.web.invalidInput
import com.andrewtinyakov.messenger.shared.web.notFound
import com.andrewtinyakov.messenger.shared.web.requirePageLimit
import org.springframework.stereotype.Service
import com.andrewtinyakov.messenger.message.web.payload.MessageChangeKind as MessageChangeKindResponse

@Service
class MessageHistoryService(
    private val messageRepository: MessageRepository,
    private val metrics: MessageMetrics,
    private val messageChangeRepository: MessageChangeRepository,
    private val messageVisibilityRepository: MessageVisibilityRepository,
    private val visibleHistoryService: VisibleHistoryService,
    private val visibleChangeRepository: VisibleChangeRepository,
    private val reads: ReadTransactions,
    private val protection: MessageProtection,
) {
    fun messages(
        chatId: ChatId,
        userId: UserId,
        afterSeq: Long?,
        beforeSeq: Long?,
        limit: Int,
    ): MessageHistoryResponse {
        require(afterSeq == null || beforeSeq == null)
        val direction = if (afterSeq != null) {
            HistoryDirection.AFTER
        } else {
            HistoryDirection.BEFORE
        }
        return metrics.timeMessages(direction) {
            val load = {
                visibleHistoryService.page(
                    chatId = chatId,
                    userId = userId,
                    cursor = afterSeq ?: beforeSeq,
                    ascending = afterSeq != null,
                    limit = limit.coerceIn(1, MAX_PAGE_SIZE),
                )
            }
            val older = beforeSeq?.let {
                reads.replica(
                    validateOnPrimary = { page ->
                        reads.primaryStatement {
                            messageVisibilityRepository.snapshot(chatId, userId)
                        } == page.snapshot
                    },
                    block = load,
                )
            }
            val result = older ?: reads.primaryStatement(load) ?: notFound()
            val state = result.snapshot
            requirePageLimit(limit)
            if (afterSeq != null && afterSeq > state.snapshotSequence) {
                invalidInput("afterSeq", "afterSeq exceeds saved history")
            }
            val page = result.page
            metrics.messagesServed(direction, page.messages.size)
            state.toHistoryResponse(
                messages = page.messages.map(protection::open),
                nextSequence = page.next,
                hasMore = page.hasMore,
                coverageAfterSequence = page.after,
                coverageThroughSequence = page.through,
            )
        }
    }

    fun around(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId?,
        anchorSequence: Long?,
        limit: Int,
    ): MessageAroundResponse = metrics.timeAround {
        val rows = reads.primary(snapshot = true) {
            val state = state(chatId, userId)
            requirePageLimit(limit)
            requireAnchorReference(messageId, anchorSequence)
            val requested = findRequestedAnchor(chatId, userId, messageId, anchorSequence)
            val anchorAt = requested?.sequence ?: anchorSequence ?: state.snapshotSequence
            val neighbours = readNeighbours(chatId, userId, state, anchorAt)
            val anchor = requested
                ?: neighbours.closestTo(anchorAt)
                ?: return@primary emptyAround(state, neighbours)
            val window = readWindow(chatId, userId, anchor, limit)
            trimWindow(state, anchor, window, limit)
        }
        rows.snapshot.toAroundResponse(
            anchorMessageId = rows.anchorMessageId,
            messages = rows.messages.map(protection::open),
            hasOlder = rows.hasOlder,
            hasNewer = rows.hasNewer,
            coverageAfterSequence = rows.coverageAfterSequence,
            coverageThroughSequence = rows.coverageThroughSequence,
        )
    }

    fun resolve(
        chatId: ChatId,
        userId: UserId,
        ids: List<MessageId>,
    ): MessageResolveResponse {
        val (state, rows) = reads.primary(snapshot = true) {
            val state = state(chatId, userId)
            if (ids.size !in 1..Message.MAX_LOOKUP_IDS ||
                ids.distinct().size != ids.size
            ) {
                invalidInput("messageIds", "Provide 1 to ${Message.MAX_LOOKUP_IDS} distinct message IDs")
            }
            state to messageRepository.findProtectedMessagesByIds(chatId, userId, ids)
        }
        return state.toResolveResponse(messages = rows.map(protection::open))
    }

    fun visibility(
        chatId: ChatId,
        userId: UserId,
    ): MessageVisibilityResponse = state(chatId, userId).toVisibilityResponse()

    fun changes(
        chatId: ChatId,
        userId: UserId,
        after: Long,
        limit: Int,
    ): MessageChangesResponse = metrics.timeChanges {
        val visible = reads.primaryStatement {
            visibleChangeRepository.page(chatId, userId, after, limit.coerceIn(1, MAX_PAGE_SIZE))
        } ?: notFound()
        val state = visible.snapshot
        requirePageLimit(limit)
        if (after < state.mutationFloor || after > state.snapshotSequence) {
            return@timeChanges resetChanges(state)
        }
        val page = cutChangePage(visible.changes, limit, state.snapshotSequence) {
            it.change.seq
        } ?: return@timeChanges changesInSnapshot(chatId, userId, after, limit)
        state.toChangesResponse(
            changes = page.rows.map {
                it.change.toChangeResponse(it.current)
            },
            nextSeq = page.nextSeq,
            resetRequired = false,
        )
    }

    private fun changesInSnapshot(
        chatId: ChatId,
        userId: UserId,
        after: Long,
        limit: Int,
    ): MessageChangesResponse = reads.primary(snapshot = true) {
        val state = state(chatId, userId)
        if (after < state.mutationFloor || after > state.snapshotSequence) {
            return@primary resetChanges(state)
        }
        val page = messageChangeRepository.page(chatId, after, state.snapshotSequence, limit)
        val current = findCurrentMessages(chatId, userId, page.changes)
        state.toChangesResponse(
            changes = page.changes.map { change ->
                change.toChangeResponse(current[change.messageId])
            },
            nextSeq = page.nextSeq,
            resetRequired = false,
        )
    }

    private fun requireAnchorReference(
        messageId: MessageId?,
        anchorSequence: Long?,
    ) {
        if (messageId == null && anchorSequence == null) {
            invalidInput(null, "Provide a messageId or anchorSequence")
        }
    }

    private fun findRequestedAnchor(
        chatId: ChatId,
        userId: UserId,
        messageId: MessageId?,
        anchorSequence: Long?,
    ): ProtectedMessage? {
        val requested = messageId?.let {
            messageRepository.findProtectedMessage(chatId, userId, it)
        }
        if (messageId != null && requested == null && anchorSequence == null) {
            notFound()
        }
        return requested
    }

    private fun readNeighbours(
        chatId: ChatId,
        userId: UserId,
        state: VisibilitySnapshot,
        anchorAt: Long,
    ): AnchorNeighbours =
        AnchorNeighbours(
            before = visiblePage(chatId, userId, minOf(anchorAt, state.snapshotSequence) + 1, false, 1),
            after = visiblePage(chatId, userId, minOf(maxOf(anchorAt - 1, 0), state.snapshotSequence), true, 1),
        )

    private fun emptyAround(
        state: VisibilitySnapshot,
        neighbours: AnchorNeighbours,
    ): AroundRows = AroundRows(
        snapshot = state,
        anchorMessageId = null,
        messages = emptyList(),
        hasOlder = neighbours.before.hasMore,
        hasNewer = neighbours.after.hasMore,
        coverageAfterSequence = neighbours.before.after,
        coverageThroughSequence = neighbours.after.through,
    )

    private fun readWindow(
        chatId: ChatId,
        userId: UserId,
        anchor: ProtectedMessage,
        limit: Int,
    ): AnchorWindow = AnchorWindow(
        older = visiblePage(chatId, userId, anchor.sequence, false, limit),
        newer = visiblePage(chatId, userId, anchor.sequence, true, limit),
    )

    private fun visiblePage(
        chatId: ChatId,
        userId: UserId,
        cursor: Long,
        ascending: Boolean,
        limit: Int,
    ): VisiblePage =
        visibleHistoryService.page(
            chatId = chatId,
            userId = userId,
            cursor = cursor,
            ascending = ascending,
            limit = limit,
        )?.page ?: notFound()

    private fun trimWindow(
        state: VisibilitySnapshot,
        anchor: ProtectedMessage,
        window: AnchorWindow,
        limit: Int,
    ): AroundRows {
        val older = window.older
        val newer = window.newer
        val newerCount = minOf(newer.messages.size, limit - 1 - minOf(older.messages.size, (limit - 1) / 2))
        val olderCount = minOf(older.messages.size, limit - 1 - newerCount)
        val rows = older.messages.takeLast(olderCount) + anchor + newer.messages.take(newerCount)
        val after = if (olderCount == older.messages.size) {
            older.after
        } else {
            rows.first().sequence - 1
        }
        val through = if (newerCount == newer.messages.size) {
            newer.through
        } else {
            rows.last().sequence
        }
        return AroundRows(
            snapshot = state,
            anchorMessageId = anchor.id,
            messages = rows,
            hasOlder = older.hasMore || older.messages.size > olderCount,
            hasNewer = newer.hasMore || newer.messages.size > newerCount,
            coverageAfterSequence = after,
            coverageThroughSequence = through,
        )
    }

    private fun resetChanges(
        state: VisibilitySnapshot,
    ): MessageChangesResponse {
        metrics.changesReset()
        return state.toChangesResponse(
            changes = emptyList(),
            nextSeq = state.snapshotSequence,
            resetRequired = true,
        )
    }

    private fun findCurrentMessages(
        chatId: ChatId,
        userId: UserId,
        page: List<MessageChange>,
    ): Map<MessageId, Message> =
        messageRepository.findMessagesByIds(
            chatId,
            userId,
            page.mapNotNull {
                it.messageId
            }.distinct(),
        )
            .associateBy {
                it.id
            }

    private fun MessageChange.toChangeResponse(
        current: Message?,
    ): MessageChangeResponse {
        val resolvedKind = if (kind == MessageChangeKind.UPSERT && current == null) {
            MessageChangeKind.REMOVED
        } else {
            kind
        }
        return MessageChangeResponse(
            seq = seq.toString(),
            kind = MessageChangeKindResponse.valueOf(resolvedKind.name),
            message = if (resolvedKind == MessageChangeKind.UPSERT) {
                current?.toResponse()
            } else {
                null
            },
            messageId = messageId?.value,
            sequence = sequence?.toString(),
            clearedThroughSequence = clearedThroughSequence?.toString(),
        )
    }

    private fun state(
        chatId: ChatId,
        userId: UserId,
    ): VisibilitySnapshot =
        messageVisibilityRepository.snapshot(chatId, userId) ?: notFound()
}
