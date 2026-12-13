package com.andrewtinyakov.messenger.message.service

import com.andrewtinyakov.messenger.auth.model.UserId
import com.andrewtinyakov.messenger.auth.repository.UserRepository
import com.andrewtinyakov.messenger.chat.model.Chat
import com.andrewtinyakov.messenger.chat.model.ChatId
import com.andrewtinyakov.messenger.chat.model.ChatKind
import com.andrewtinyakov.messenger.chat.repository.ChatRepository
import com.andrewtinyakov.messenger.chat.service.DirectChatService
import com.andrewtinyakov.messenger.generated.messaging.command.SendMessageCommandV1
import com.andrewtinyakov.messenger.generated.messaging.event.SendRejectionReason
import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStage
import com.andrewtinyakov.messenger.infrastructure.monitoring.SendStageRecorder
import com.andrewtinyakov.messenger.message.messaging.MessageSendOutbox
import com.andrewtinyakov.messenger.message.model.CommandResult
import com.andrewtinyakov.messenger.message.model.ForwardSource
import com.andrewtinyakov.messenger.message.model.Message
import com.andrewtinyakov.messenger.message.model.MessageId
import com.andrewtinyakov.messenger.message.model.PendingMessage
import com.andrewtinyakov.messenger.message.model.PreparedSend
import com.andrewtinyakov.messenger.message.model.ProtectedMessage
import com.andrewtinyakov.messenger.message.model.RequestId
import com.andrewtinyakov.messenger.message.model.SavedMessage
import com.andrewtinyakov.messenger.message.model.SealedSend
import com.andrewtinyakov.messenger.message.model.SendChatContext
import com.andrewtinyakov.messenger.message.model.SendDecision
import com.andrewtinyakov.messenger.message.model.SendRequest
import com.andrewtinyakov.messenger.message.model.SendResult
import com.andrewtinyakov.messenger.message.model.SendResultStatus
import com.andrewtinyakov.messenger.message.model.SendTarget
import com.andrewtinyakov.messenger.message.monitoring.MessageSendMetrics
import com.andrewtinyakov.messenger.message.monitoring.SendTransactionCompletion
import com.andrewtinyakov.messenger.message.monitoring.TransactionWindow
import com.andrewtinyakov.messenger.message.repository.MessageRepository
import com.andrewtinyakov.messenger.message.repository.SendReservation
import com.andrewtinyakov.messenger.shared.id.newId
import org.springframework.stereotype.Service
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate
import java.time.Clock
import java.time.OffsetDateTime

@Service
class MessageSendService(
    private val messageRepository: MessageRepository,
    private val chatRepository: ChatRepository,
    private val directChatService: DirectChatService,
    private val userRepository: UserRepository,
    private val messageSendOutbox: MessageSendOutbox,
    private val tx: TransactionTemplate,
    private val clock: Clock,
    private val metrics: MessageSendMetrics,
    private val preparation: MessageSendPreparationService,
) {
    fun process(
        command: SendMessageCommandV1,
    ): CommandResult {
        val send = preparation.prepare(listOf(command)).single()
        return inSingleSendTransaction(send.request) { window ->
            send(listOf(send), window).single()
        }
    }

    fun rejectDeadLettered(
        command: SendMessageCommandV1,
    ) {
        val send = preparation.prepare(listOf(command)).single()
        tx.executeWithoutResult {
            if (send.key in reserve(listOf(send))) {
                val result = rejected(send, SendRejectionReason.PROCESSING_FAILED)
                messageRepository.insertSendResult(result)
                messageSendOutbox.enqueueRejection(send.request, result.reason!!)
            }
        }
    }

    internal fun processBatchInTransaction(
        sends: List<PreparedSend>,
    ): List<CommandResult> {
        check(TransactionSynchronizationManager.isActualTransactionActive()) {
            "Send batch requires an active transaction"
        }
        val window = metrics.transactionStarted(sends.size)
        SendTransactionCompletion.onCompletion {
            window.completed()
        }
        try {
            return send(sends, window)
        } finally {
            window.callbackFinished()
        }
    }

    private fun inSingleSendTransaction(
        request: SendRequest,
        action: (TransactionWindow) -> CommandResult,
    ): CommandResult {
        val window = metrics.transactionStarted()
        var synchronized = false
        try {
            return tx.execute {
                SendTransactionCompletion.onCompletion { completion ->
                    SendStageRecorder.record(completion.stage, requestId = request.requestId.value)
                    window.completed()
                }
                synchronized = true
                try {
                    action(window)
                } finally {
                    window.callbackFinished()
                    SendStageRecorder.record(SendStage.TRANSACTION_CALLBACK_FINISHED, requestId = request.requestId.value)
                }
            }
        } finally {
            if (!synchronized) {
                window.completed()
            }
        }
    }

    private fun send(
        sends: List<PreparedSend>,
        window: TransactionWindow,
    ): List<CommandResult> {
        val requests = sends.map(PreparedSend::request)
        val target = sharedTarget(requests)
        val reserved = reserve(sends)
        val repeats = requests.filterNot {
            it.key in reserved
        }
        val priorResults = if (repeats.isEmpty()) {
            emptyMap()
        } else {
            findPriorResults(repeats)
        }
        check(
            repeats.all {
                it.key in priorResults
            },
        ) {
            "Concurrent send result unavailable"
        }
        val firstAttempts = requests.filterNot {
            it.key in priorResults
        }
            .distinctBy {
                it.key
            }
        val requestRejections = firstAttempts.associate {
            it.key to requestRejection(it)
        }
        val sendable = firstAttempts.filter {
            requestRejections[it.key] == null
        }
        val context = if (firstAttempts.isEmpty()) {
            SendChatContext.REPEATS_ONLY
        } else {
            inspectChat(lockChat(resolveChat(target, sendable), requests, window), requests, sendable)
        }
        val decisions = decide(sends, priorResults, requestRejections, context)
        return recordDecisions(decisions, context)
    }

    private fun reserve(
        sends: List<PreparedSend>,
    ): Set<Pair<UserId, RequestId>> {
        val reserved = messageRepository.reserveSends(
            sends.distinctBy {
                it.key
            }
                .map {
                    val request = it.request
                    SendReservation(request.senderId, request.requestId, request.chatId, request.recipientId, it.fingerprint)
                },
        )
        SendStageRecorder.requests(SendStage.REQUEST_LOCKS_ACQUIRED, sends) {
            it.request.requestId.value
        }
        return reserved
    }

    private fun sharedTarget(
        requests: List<SendRequest>,
    ): SendTarget {
        val target = SendTarget.from(requests.first())
        require(
            requests.all {
                SendTarget.from(it) == target
            },
        ) {
            "Send batch must share one target"
        }
        return target
    }

    private fun findPriorResults(
        requests: List<SendRequest>,
    ): Map<Pair<UserId, RequestId>, SendResult> {
        val results = messageRepository.findSendResults(
            requests.groupBy {
                it.senderId
            }
                .mapValues { (_, sends) ->
                    sends.map {
                        it.requestId
                    }
                },
        )
            .associateBy {
                it.senderId to it.requestId
            }
        SendStageRecorder.requests(SendStage.RESULTS_LOOKED_UP, requests) {
            it.requestId.value
        }
        return results
    }

    private fun requestRejection(
        request: SendRequest,
    ): SendRejectionReason? =
        request.draftReferenceRejection ?: request.bodyRejection ?: recipientRejection(request)

    private fun recipientRejection(
        request: SendRequest,
    ): SendRejectionReason? {
        val recipientId = request.recipientId ?: return null
        return when {
            recipientId == request.senderId -> SendRejectionReason.INVALID_RECIPIENT
            !userRepository.existsById(recipientId) -> SendRejectionReason.RECIPIENT_NOT_FOUND
            else -> null
        }
    }

    private fun resolveChat(
        target: SendTarget,
        sendable: List<SendRequest>,
    ): ChatId? = when (target) {
        is SendTarget.ExistingChat -> {
            target.id
        }

        is SendTarget.DirectPair -> {
            sendable.firstOrNull()
                ?.let { first ->
                    directChatService.createForFirstMessage(
                        senderId = first.senderId,
                        recipientId = checkNotNull(first.recipientId),
                        requestId = first.requestId,
                    )
                }
        }
    }

    private fun lockChat(
        chatId: ChatId?,
        requests: List<SendRequest>,
        window: TransactionWindow,
    ): Chat? {
        val chat = chatId?.let {
            metrics.timeChatLock {
                chatRepository.findByIdForUpdate(chatId = it)
            }
        }
        if (chat != null) {
            window.chatLocked()
        }
        SendStageRecorder.requests(SendStage.CHAT_LOCKED, requests) {
            it.requestId.value
        }
        return chat
    }

    private fun inspectChat(
        chat: Chat?,
        requests: List<SendRequest>,
        sendable: List<SendRequest>,
    ): SendChatContext {
        val members = when (chat?.kind) {
            null -> emptySet()

            ChatKind.DIRECT -> chatRepository.findMemberIds(chat.id).toSet()

            ChatKind.GROUP -> chatRepository.existingMemberIds(
                chat.id,
                sendable.map {
                    it.senderId
                }.distinct(),
            )
        }
        SendStageRecorder.requests(SendStage.MEMBERSHIP_CHECKED, requests) {
            it.requestId.value
        }
        val memberRequests = sendable.filter {
            it.senderId in members
        }
        return SendChatContext(
            chat = chat,
            members = members,
            replyTargets = chat?.let {
                findReplyTargets(it.id, memberRequests)
            }.orEmpty(),
            forwardSources = findForwardSources(memberRequests),
        )
    }

    private fun findReplyTargets(
        chatId: ChatId,
        requests: List<SendRequest>,
    ): Map<Pair<UserId, MessageId>, ProtectedMessage> =
        requests.filter {
            it.replyToMessageId != null
        }
            .groupBy {
                it.senderId
            }
            .flatMap { (sender, sends) ->
                messageRepository.findProtectedMessagesByIds(
                    chatId,
                    sender,
                    sends.mapNotNull {
                        it.replyToMessageId
                    }.distinct(),
                )
                    .filter {
                        it.deletedAt == null
                    }
                    .map {
                        (sender to it.id) to it
                    }
            }.toMap()

    private fun findForwardSources(
        requests: List<SendRequest>,
    ): Map<Pair<UserId, ForwardSource>, Message> =
        requests.mapNotNull { request ->
            request.forwardSource?.let {
                request.senderId to it
            }
        }
            .groupBy({ (sender, source) -> sender to source.chatId }, { (_, source) -> source.messageId })
            .flatMap { (key, ids) ->
                val (sender, sourceChat) = key
                ids.distinct().chunked(Message.MAX_LOOKUP_IDS)
                    .flatMap { chunk ->
                        messageRepository.findMessagesByIds(sourceChat, sender, chunk)
                            .filter {
                                it.deletedAt == null
                            }
                            .map {
                                (sender to ForwardSource(sourceChat, it.id)) to it
                            }
                    }
            }.toMap()

    private fun decide(
        sends: List<PreparedSend>,
        priorResults: Map<Pair<UserId, RequestId>, SendResult>,
        requestRejections: Map<Pair<UserId, RequestId>, SendRejectionReason?>,
        context: SendChatContext,
    ): List<SendDecision> {
        val fingerprintsInBatch = mutableMapOf<Pair<UserId, RequestId>, String>()
        return sends.map { send ->
            val request = send.request
            val previousFingerprint = priorResults[request.key]?.fingerprint ?: fingerprintsInBatch[request.key]
            if (previousFingerprint != null) {
                SendDecision.Repeated(send, previousFingerprint)
            } else {
                fingerprintsInBatch[request.key] = send.fingerprint
                val reason = requestRejections[request.key] ?: context.rejection(request)
                if (reason != null) {
                    SendDecision.Rejected(send, reason)
                } else {
                    SendDecision.Accepted(send)
                }
            }
        }
    }

    private fun recordDecisions(
        decisions: List<SendDecision>,
        context: SendChatContext,
    ): List<CommandResult> {
        val results = decisions.map { decision ->
            when (decision) {
                is SendDecision.Repeated -> duplicateOutcome(decision.send, decision.previousFingerprint)
                is SendDecision.Rejected -> rejectedOutcome(decision.send, decision.reason)
                is SendDecision.Accepted -> CommandResult.SAVED
            }
        }
        val accepted = decisions.filterIsInstance<SendDecision.Accepted>()
            .map {
                it.send
            }
        if (accepted.isNotEmpty()) {
            saveAccepted(checkNotNull(context.chat), accepted, context)
        }
        return results
    }

    private fun saveAccepted(
        chat: Chat,
        acceptedSends: List<PreparedSend>,
        context: SendChatContext,
    ) {
        val accepted = acceptedSends.map(PreparedSend::request)
        val firstSequence = checkNotNull(
            chatRepository.allocateSequencesForMembers(
                chat.id,
                accepted.map {
                    it.senderId
                },
            ),
        ) {
            "Chat membership changed during a locked send batch"
        }
        SendStageRecorder.requests(SendStage.SEQUENCES_ALLOCATED, accepted) {
            it.requestId.value
        }
        val rooms = messageSendOutbox.rooms(chat, context.members)
        val pending = acceptedSends.mapIndexed { index, send ->
            prepareMessage(
                send = send,
                chat = chat,
                sequence = firstSequence + index,
                rooms = rooms,
                forwarded = context.forwardSource(send.request),
            )
        }
        messageRepository.insertSavedMessages(
            pending.map {
                it.saved
            },
        )
        SendStageRecorder.requests(SendStage.MESSAGES_RESULTS_WRITTEN, accepted) {
            it.requestId.value
        }
        messageSendOutbox.enqueueSaved(
            pending.flatMap {
                it.events
            },
        )
        SendStageRecorder.requests(SendStage.OUTBOX_WRITTEN, accepted) {
            it.requestId.value
        }
    }

    private fun duplicateOutcome(
        send: PreparedSend,
        previousFingerprint: String,
    ): CommandResult {
        if (preparation.fingerprintMatches(send, previousFingerprint)) {
            return CommandResult.DUPLICATE
        }
        messageSendOutbox.enqueueRejection(send.request, SendRejectionReason.REQUEST_ID_CONFLICT)
        return CommandResult.CONFLICT
    }

    private fun rejectedOutcome(
        send: PreparedSend,
        reason: SendRejectionReason,
    ): CommandResult {
        messageRepository.insertSendResult(rejected(send, reason))
        SendStageRecorder.record(SendStage.MESSAGES_RESULTS_WRITTEN, requestId = send.request.requestId.value)
        messageSendOutbox.enqueueRejection(request = send.request, reason = reason)
        return CommandResult.REJECTED
    }

    private fun prepareMessage(
        send: PreparedSend,
        chat: Chat,
        sequence: Long,
        rooms: List<String>,
        forwarded: Message?,
    ): PendingMessage {
        val request = send.request
        val chatId = chat.id
        val sealed = send.sealed?.takeIf {
            forwarded == null && it.body.chatId == chatId.value
        } ?: sealInTransaction(chatId, forwarded?.body ?: request.body)
        val message = ProtectedMessage(
            id = sealed.messageId,
            chatId = chatId,
            sequence = sequence,
            senderId = request.senderId,
            body = sealed.body,
            createdAt = OffsetDateTime.now(clock),
            replyToMessageId = request.replyToMessageId,
            forwardedFromUserId = forwarded?.let {
                it.forwardedFromUserId ?: it.senderId
            },
        )
        val saved = SavedMessage(
            message,
            SendResult(
                senderId = request.senderId,
                requestId = request.requestId,
                chatId = chatId,
                recipientId = request.recipientId,
                fingerprint = send.fingerprint,
                status = SendResultStatus.SAVED,
                messageId = message.id,
                sequence = sequence,
                reason = null,
            ),
        )
        return PendingMessage(
            saved,
            messageSendOutbox.savedReferences(request, chat, message.id, sequence, rooms),
        )
    }

    private fun sealInTransaction(
        chatId: ChatId,
        body: String,
    ): SealedSend {
        val messageId = MessageId(newId())
        return SealedSend(messageId, preparation.sealNew(chatId, messageId, body))
    }

    private fun rejected(
        send: PreparedSend,
        reason: SendRejectionReason,
    ) = SendResult(
        senderId = send.request.senderId,
        requestId = send.request.requestId,
        chatId = send.request.chatId,
        recipientId = send.request.recipientId,
        fingerprint = send.fingerprint,
        status = SendResultStatus.REJECTED,
        messageId = null,
        sequence = null,
        reason = reason,
    )
}
