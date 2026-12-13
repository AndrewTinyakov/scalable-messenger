import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { Chat } from '../entities/chat/model'
import type { ChatRecovery } from '../entities/message/chatRecovery'
import type { SavedSend, SendRequests } from '../entities/message/sendRequests'
import { isUnresolved } from '../entities/message/sendStorage'
import { EventType, FrameType } from '../shared/api/generated/socket-vocabulary'
import { earliestRetryAt, isWaitingFailure, type api } from '../shared/api/http'
import {
  decodeChatActivity,
  latestChannelChat,
  type ActivityMessage,
  type SocketEvent,
} from '../shared/api/socket'
import { connectSocket, type ConnectionState } from '../shared/api/socketConnection'
import { runtimeConfig } from '../shared/config/runtime'
import { retryDelay, settleDelay, timerDelay } from '../shared/lib/retry'
import type { RemovalPosition } from './membershipChecks'
import type { PreviewFence, SupersededSummary } from './useChatDirectory'

const GROUP_RENEWAL_COMMANDS: readonly FrameType[] = [FrameType.SUBSCRIBE, FrameType.SUBSCRIBE_MANY]
const GROUP_RENEWAL_ERRORS = ['RATE_LIMITED', 'DEPENDENCY_UNAVAILABLE']

interface MessengerSocketOptions {
  onFeatureEvent(event: SocketEvent): boolean
  onPresenceEvent(event: SocketEvent): boolean
  sessionApi: ReturnType<typeof api.forSession>
  userId: string
  recovery: ChatRecovery
  requests: SendRequests
  socketRef: MutableRefObject<WebSocket | null>
  socketGenerationRef: MutableRefObject<number>
  focusFreshAtRef: MutableRefObject<number>
  focusRequestRef: MutableRefObject<Promise<void> | null>
  selectedRef: MutableRefObject<string | null>
  setConnectionGeneration: Dispatch<SetStateAction<number>>
  setNextRetryAt: Dispatch<SetStateAction<number | null>>
  retryNowRef: MutableRefObject<() => void>
  setConnection: Dispatch<SetStateAction<ConnectionState>>
  onSessionRevoked(): void
  reconcilePending(retryUnknown?: boolean): Promise<void>
  refreshChats(full?: boolean, invalidated?: boolean): Promise<Chat[]>
  listChats(): Chat[]
  refreshChatSummaries(chatIds: string[]): Promise<SupersededSummary[]>
  discardSummaryResponses(chatId: string): void
  applyActivity(
    chatId: string,
    sequence: string,
    message: ActivityMessage,
    skipped?: number,
  ): boolean
  fencePreviews(chatId: string, cutoff: PreviewFence): void
  catchUp(chatId: string, fromStart?: boolean, fresh?: boolean): Promise<void>
  selectResolvedDraft(saved: SavedSend): boolean
  suspectRemoval(chatId: string, position?: RemovalPosition): void
  confirmMembership(chatId: string): void
  retryMembershipChecks(): void
}

const PREVIEW_LENGTH = 160
const SUMMARY_BATCH = 100

function activityMessage(
  frame: Extract<SocketEvent, { type: typeof EventType.MESSAGE_SAVED }>,
  chats: Chat[],
): ActivityMessage | null {
  const sender = chats
    .find((chat) => chat.id === frame.chatId)
    ?.members.find((member) => member.id === frame.senderId)
  if (!sender) return null
  return {
    messageId: frame.messageId,
    senderId: frame.senderId,
    senderUsername: sender.username,
    createdAt: frame.createdAt,
    preview: [...frame.body].slice(0, PREVIEW_LENGTH).join(''),
  }
}

function websocketUrl(): string {
  return runtimeConfig.wsUrl
}

function socketErrorMessage(code?: string): string {
  switch (code) {
    case 'UNAUTHORIZED':
      return 'You can no longer send to this chat.'
    case 'PUBLISH_UNKNOWN':
      return 'Queue confirmation was lost. Check status before retrying.'
    case 'DEPENDENCY_UNAVAILABLE':
      return 'The message service is unavailable. Try again.'
    case 'PUBLISH_FAILED':
      return 'The message could not be queued. Try again.'
    default:
      return 'Could not queue this message. Try again.'
  }
}

export function useMessengerSocket({
  onFeatureEvent,
  onPresenceEvent,
  sessionApi,
  userId,
  recovery,
  requests,
  socketRef,
  socketGenerationRef,
  focusFreshAtRef,
  focusRequestRef,
  selectedRef,
  setConnection,
  setNextRetryAt,
  setConnectionGeneration,
  retryNowRef,
  onSessionRevoked,
  reconcilePending,
  refreshChats,
  listChats,
  refreshChatSummaries,
  discardSummaryResponses,
  applyActivity,
  fencePreviews,
  catchUp,
  selectResolvedDraft,
  suspectRemoval,
  confirmMembership,
  retryMembershipChecks,
}: MessengerSocketOptions) {
  const groupRetryRef = useRef<number | undefined>(undefined)
  const groupRetryAttemptsRef = useRef(0)
  const userSeqRef = useRef(0n)
  const createdChatRef = useRef<string | null>(null)

  useEffect(() => {
    let summary:
      | { phase: 'idle' | 'refreshing' | 'closed' }
      | {
          phase: 'scheduled'
          timer: ReturnType<typeof setTimeout>
        } = { phase: 'idle' }
    const disposed = () => summary.phase === 'closed'
    const summaryChats = new Map<string, string | null>()
    let summaryFailures = 0
    let summaryRetryAt = 0
    const summaryDelay = (delay: number) => timerDelay(Math.max(delay, summaryRetryAt - Date.now()))
    let requestedSummaries = new Set<string>()
    const refreshSummaries = async () => {
      if (disposed() || summary.phase === 'refreshing') return
      if (Date.now() < summaryRetryAt) {
        summary = {
          phase: 'scheduled',
          timer: setTimeout(() => void refreshSummaries(), summaryDelay(0)),
        }
        return
      }
      summary = { phase: 'refreshing' }
      const batch = [...summaryChats].slice(0, SUMMARY_BATCH)
      for (const [id] of batch) summaryChats.delete(id)
      const rows = new Map(listChats().map((chat) => [chat.id, chat]))
      const reasons = new Map(batch)
      const ids = batch
        .filter(([id, sequence]) => {
          const row = rows.get(id)
          return row && (sequence === null || BigInt(row.lastSequence) < BigInt(sequence))
        })
        .map(([id]) => id)
      requestedSummaries = new Set(ids)
      let superseded: SupersededSummary[] = []
      try {
        superseded = await refreshChatSummaries(ids)
        summaryFailures = 0
        summaryRetryAt = 0
      } catch (cause) {
        if (disposed()) return
        if (isWaitingFailure(cause)) {
          summaryFailures += 1
          summaryRetryAt = earliestRetryAt(cause)
          for (const [id, sequence] of batch)
            if (requestedSummaries.has(id)) invalidateSummary(id, false, sequence)
        }
      }
      if (disposed()) return
      for (const { chatId, lastSequence } of superseded)
        if (requestedSummaries.has(chatId))
          invalidateSummary(chatId, false, reasons.get(chatId) === null ? null : lastSequence)
      requestedSummaries = new Set()
      summary = summaryChats.size
        ? {
            phase: 'scheduled',
            timer: setTimeout(
              () => void refreshSummaries(),
              summaryDelay(
                summaryFailures > 0 ? retryDelay(summaryFailures) : 500 + Math.random() * 1500,
              ),
            ),
          }
        : { phase: 'idle' }
    }
    const invalidateSummary = (id: string, jitter = false, sequence: string | null = null) => {
      if (disposed()) return
      if (summaryChats.size >= SUMMARY_BATCH && !summaryChats.has(id)) {
        void refreshChats(true, true)
        return
      }
      const queued = summaryChats.get(id)
      if (queued === undefined) summaryChats.set(id, sequence)
      else if (queued === null || sequence === null) summaryChats.set(id, null)
      else if (BigInt(sequence) > BigInt(queued)) summaryChats.set(id, sequence)
      if (summary.phase === 'idle')
        summary = {
          phase: 'scheduled',
          timer: setTimeout(
            () => void refreshSummaries(),
            summaryDelay(500 + (jitter ? Math.random() * 1500 : 0)),
          ),
        }
    }
    const close = connectSocket({
      url: websocketUrl(),
      ticket: (signal) => sessionApi.wsTicket(signal),
      onState: setConnection,
      onRetryScheduled: setNextRetryAt,
      onSessionRevoked,
      settleDelay: () => (requests.list().some(isUnresolved) ? 0 : settleDelay()),
      onOpen: (socket) => {
        setConnectionGeneration((value) => value + 1)
        socketGenerationRef.current += 1
        focusFreshAtRef.current = 0
        socketRef.current = socket
        recovery.onSocketOpened(selectedRef.current)
        void reconcilePending(true)
        retryMembershipChecks()
      },
      onEvent: (frame, socket) => {
        if ('userSeq' in frame && typeof frame.userSeq === 'string') {
          const userSeq = BigInt(frame.userSeq)
          if (userSeqRef.current > 0n && userSeq > userSeqRef.current + 1n)
            void refreshChats(true, true)
          if (userSeq > userSeqRef.current) userSeqRef.current = userSeq
        }
        if (frame.type === EventType.LATEST) {
          for (const item of frame.items) {
            const chatId = latestChannelChat(item.channel)
            if (chatId && item.stale) {
              discardSummaryResponses(chatId)
              invalidateSummary(chatId, true)
              continue
            }
            const activity = chatId && item.data ? decodeChatActivity(chatId, item.data) : null
            if (!chatId || !activity) continue
            if (
              !activity.message ||
              !applyActivity(chatId, activity.sequence, activity.message, item.skipped)
            )
              invalidateSummary(chatId, true, activity.sequence)
          }
          return
        }
        if (frame.type === EventType.UNSUBSCRIBED) {
          const chatId = latestChannelChat(frame.channel)
          if (chatId) {
            summaryChats.delete(chatId)
            requestedSummaries.delete(chatId)
            discardSummaryResponses(chatId)
            suspectRemoval(chatId)
          } else void refreshChats(false, true)
          return
        }
        if (frame.type === 'history_changed' || frame.type === 'message_changed')
          discardSummaryResponses(frame.chatId)
        if (frame.type === 'history_changed' && frame.memberSeq !== undefined)
          fencePreviews(frame.chatId, { through: frame.sequence })
        if (frame.type === EventType.MESSAGE_SAVED) {
          const message = activityMessage(frame, listChats())
          if (!message || !applyActivity(frame.chatId, frame.sequence, message))
            invalidateSummary(frame.chatId, false, frame.sequence)
        } else if (
          frame.type === 'message_changed' ||
          frame.type === 'history_changed' ||
          (frame.type === 'reads_changed' && frame.memberSeq !== undefined)
        )
          invalidateSummary(frame.chatId)
        if (frame.type === 'history_changed') void refreshChats(false, true)
        if (frame.type === 'message_changed') requests.revised(frame.messageId)
        if (frame.type === 'chat_preferences_changed') {
          if (listChats().some((chat) => chat.id === frame.chatId)) invalidateSummary(frame.chatId)
          else void refreshChats(false, true)
          onFeatureEvent(frame)
          return
        }
        if (onPresenceEvent(frame) || onFeatureEvent(frame)) return
        if (frame.type === EventType.SUBSCRIBED) {
          confirmMembership(frame.chatId)
          recovery.onSubscribed(frame.chatId)
        }
        if (frame.type === EventType.SUBSCRIBED && frame.chatId === selectedRef.current) {
          window.clearTimeout(groupRetryRef.current)
          groupRetryRef.current = undefined
          groupRetryAttemptsRef.current = 0
        } else if (frame.type === EventType.CHAT_CREATED) {
          confirmMembership(frame.chatId)
          if (frame.chatId === selectedRef.current) createdChatRef.current = frame.chatId
          void refreshChats(false, true).then((list) => {
            if (disposed() || socketRef.current !== socket) return
            const created = createdChatRef.current
            createdChatRef.current = null
            if (created && list.some((chat) => chat.id === created)) {
              recovery.onChatCreated(created)
            }
          })
        } else if (frame.type === EventType.MEMBERSHIP_CHANGED) {
          void refreshChats(false, true)
        } else if (frame.type === EventType.QUEUED) {
          requests.queued(frame.requestId)
        } else if (frame.type === EventType.MESSAGE_SAVED) {
          if (!listChats().some((item) => item.id === frame.chatId)) {
            if (
              frame.chatId === selectedRef.current ||
              requests.list().some((send) => send.requestId === frame.requestId)
            )
              createdChatRef.current = frame.chatId
            void refreshChats(false, true).then((list) => {
              if (disposed() || socketRef.current !== socket) return
              const created = createdChatRef.current
              createdChatRef.current = null
              if (created && list.some((chat) => chat.id === created))
                recovery.onChatCreated(created)
            })
          }
          void recovery.onLive(
            {
              id: frame.messageId,
              chatId: frame.chatId,
              sequence: frame.sequence,
              senderId: frame.senderId,
              body: frame.body,
              createdAt: frame.createdAt,
              messageVersion: frame.messageVersion,
              replyToMessageId: frame.replyToMessageId,
              replySenderId: frame.replySenderId,
              replyBody: frame.replyBody,
              replyDeleted: frame.replyDeleted,
              replyVersion: frame.replyVersion,
              forwardedFromUserId: frame.forwardedFromUserId,
            },
            frame.room,
            () =>
              !disposed() && socketRef.current === socket && socket.readyState === WebSocket.OPEN,
            frame.epoch,
            frame.streamId,
          )
          if (frame.requestId) {
            const saved = requests.saved(
              frame.requestId,
              frame.chatId,
              frame.messageId,
              frame.sequence,
            )
            if (saved) selectResolvedDraft(saved)
            if (!recovery.acceptsSaved(frame.chatId, frame.messageId, frame.sequence))
              requests.revised(frame.messageId)
          }
        } else if (frame.type === EventType.SEND_REJECTED) {
          requests.rejected(frame.requestId, frame.reason)
        } else if (frame.type === EventType.ERROR && frame.requestId) {
          if (
            ['RATE_LIMITED', 'ROOM_LIMIT', 'DEPENDENCY_UNAVAILABLE', 'PUBLISH_FAILED'].includes(
              frame.code ?? '',
            )
          )
            requests.transient(frame.requestId)
          else if (frame.code === 'PUBLISH_UNKNOWN') requests.unknown(frame.requestId)
          else requests.retryable(frame.requestId, socketErrorMessage(frame.code))
        } else if (
          frame.type === EventType.ERROR &&
          !frame.requestId &&
          frame.code === 'UNAUTHORIZED'
        ) {
          void refreshChats(false, true)
        } else if (
          frame.type === EventType.ERROR &&
          !frame.requestId &&
          (frame.command === undefined
            ? frame.code === 'DEPENDENCY_UNAVAILABLE'
            : GROUP_RENEWAL_COMMANDS.includes(frame.command) &&
              GROUP_RENEWAL_ERRORS.includes(frame.code))
        ) {
          if (groupRetryRef.current === undefined) {
            groupRetryRef.current = window.setTimeout(() => {
              groupRetryRef.current = undefined
              const active = selectedRef.current
              if (active) recovery.renewGroup(active)
            }, retryDelay(++groupRetryAttemptsRef.current))
          }
        } else if (frame.type === EventType.RECOVERY_FAILED) {
          void catchUp(frame.chatId, false, true)
          void reconcilePending()
        } else if (frame.type === EventType.SUBSCRIPTION_EXPIRED) {
          recovery.onSubscriptionExpired(frame.chatId)
        } else if (frame.type === EventType.MEMBER_REMOVED) {
          if (frame.memberId !== userId) {
            void refreshChats(false, true)
            return
          }
          suspectRemoval(frame.chatId, {
            room: frame.room,
            sequence: (frame.seq ?? frame.userSeq)!,
          })
        }
      },
      onClose: () => {
        socketGenerationRef.current += 1
        focusFreshAtRef.current = 0
        focusRequestRef.current = null
        createdChatRef.current = null
        requests.disconnected()
        socketRef.current = null
        recovery.onSocketClosed()
        window.clearTimeout(groupRetryRef.current)
        groupRetryRef.current = undefined
      },
    })
    retryNowRef.current = close.retryNow
    return () => {
      retryNowRef.current = () => {}
      if (summary.phase === 'scheduled') clearTimeout(summary.timer)
      summary = { phase: 'closed' }
      summaryChats.clear()
      close()
    }
  }, [
    onFeatureEvent,
    onPresenceEvent,
    setNextRetryAt,
    setConnectionGeneration,
    retryNowRef,
    catchUp,
    onSessionRevoked,
    recovery,
    reconcilePending,
    refreshChats,
    requests,
    selectResolvedDraft,
    sessionApi,
    userId,
    listChats,
    refreshChatSummaries,
    discardSummaryResponses,
    applyActivity,
    fencePreviews,
    suspectRemoval,
    confirmMembership,
    retryMembershipChecks,
  ])
}
