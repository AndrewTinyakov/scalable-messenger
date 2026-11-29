import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import {
  compareChats,
  withPinnedOrder,
  type Chat,
  type ChatPreferences,
  type ChatSummary,
} from '../entities/chat/model'
import { ChatKind } from '../shared/api/generated/socket-vocabulary'
import { ApiError, type api } from '../shared/api/http'
import type { ActivityMessage } from '../shared/api/socket'

type SessionApi = ReturnType<typeof api.forSession>
const UNREAD_WINDOW = 256
export const ESTIMATE_QUIET_MS = 5000

export type PreviewFence = { through?: string; cleared?: string; messageIds?: string[] }
export type SupersededSummary = { chatId: string; lastSequence: string }
type RowSummary = ChatSummary | Chat

function raiseGeneration(generations: Map<string, number>, chatId: string, generation: number) {
  generations.set(chatId, Math.max(generations.get(chatId) ?? 0, generation))
}

type Fence = { through: bigint; cleared: bigint; messageIds: Set<string>; generation: number }

interface ChatDirectoryOptions {
  sessionApi: SessionApi
  userId: string
  selectedId: string | null
  selectedIdRef: MutableRefObject<string | null>
  recordLatest(chatId: string, sequence: string): void
  onRefreshed(chats: Chat[]): void
  setError(message: string | null): void
}

export function useChatDirectory({
  sessionApi,
  userId,
  selectedId,
  selectedIdRef,
  recordLatest,
  onRefreshed,
  setError,
}: ChatDirectoryOptions) {
  const [chats, setChats] = useState<Chat[]>([])
  const [nextChatCursor, setNextChatCursor] = useState<string | null>(null)
  const [loadingMoreChats, setLoadingMoreChats] = useState(false)
  const [loading, setLoading] = useState(true)
  const chatsRef = useRef(chats)
  const removedChatRef = useRef(new Set<string>())
  const removalGenerationRef = useRef(0)
  const refreshGenerationRef = useRef(0)
  const requestGenerationRef = useRef(0)
  const appliedDirectoryGenerationRef = useRef(0)
  const appliedSummaryGenerationsRef = useRef(new Map<string, number>())
  const refreshRequestRef = useRef<{
    promise: Promise<Chat[]>
    phase: 'refreshing' | 'invalidated'
    full: boolean
  } | null>(null)
  const refreshSuccessRef = useRef(0)
  const activeRef = useRef(true)
  const optimisticReads = useRef(new Map<string, { through: string; pending: boolean }>())
  const applyOptimisticRead = useCallback(
    (chat: Chat): Chat => {
      const read = optimisticReads.current.get(chat.id)
      return read &&
        (BigInt(read.through) >= BigInt(chat.lastSequence) ||
          (read.pending && selectedIdRef.current === chat.id))
        ? { ...chat, unreadCount: 0, unreadCountCapped: false, unreadEstimated: undefined }
        : { unreadCount: 0, unreadCountCapped: false, ...chat }
    },
    [selectedIdRef],
  )

  const previewFences = useRef(new Map<string, Fence>())
  const estimateTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const timers = estimateTimers.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [sessionApi])
  const fenced = useCallback(
    (chatId: string, sequence: string, messageId?: string, requestGeneration = 0) => {
      const fence = previewFences.current.get(chatId)
      if (!fence) return false
      const through = requestGeneration < fence.generation ? fence.through : fence.cleared
      return (
        BigInt(sequence) <= through || (messageId !== undefined && fence.messageIds.has(messageId))
      )
    },
    [],
  )
  const refetchFencedRef = useRef<(chatId: string) => void>(() => {})
  const membershipGenerationsRef = useRef(new Map<string, number>())
  const withCurrentMembership = useCallback(
    (chat: Chat, requestGeneration: number, current?: Chat): Chat =>
      current && (membershipGenerationsRef.current.get(chat.id) ?? 0) > requestGeneration
        ? {
            ...chat,
            name: current.name,
            ownerId: current.ownerId,
            members: current.members,
            memberCount: current.memberCount,
          }
        : chat,
    [],
  )
  const withoutFencedPreview = useCallback(
    (chat: Chat, requestGeneration: number): Chat =>
      chat.lastMessage &&
      fenced(chat.id, chat.lastMessage.sequence, chat.lastMessage.id, requestGeneration)
        ? { ...chat, lastMessage: null }
        : chat,
    [fenced],
  )
  useEffect(() => {
    activeRef.current = true
    return () => {
      activeRef.current = false
      refreshGenerationRef.current += 1
      appliedDirectoryGenerationRef.current = ++requestGenerationRef.current
      refreshRequestRef.current = null
    }
  }, [sessionApi])

  const fetchChats = useCallback(
    async (full = false) => {
      const refreshGeneration = ++refreshGenerationRef.current
      const requestGeneration = ++requestGenerationRef.current
      try {
        const removalGeneration = removalGenerationRef.current
        const previouslyLoaded = chatsRef.current
        const target = full ? Math.max(100, previouslyLoaded.length) : 100
        const list: Chat[] = []
        const seen = new Set<string>()
        const cursors = new Set<string>()
        let cursor: string | null = null
        do {
          const page = await sessionApi.chats(cursor || undefined)
          for (const chat of page.chats) {
            if (seen.has(chat.id)) continue
            seen.add(chat.id)
            list.push(chat)
          }
          cursor = page.nextCursor
          if (cursor && cursors.has(cursor)) throw new Error('Chat cursor repeated')
          if (cursor) cursors.add(cursor)
        } while (cursor && list.length < target)
        const current = chatsRef.current.find((chat) => chat.id === selectedIdRef.current)
        let fallback: { chatId: string; cached: 'row' | 'members' } | null = null
        let removedSelected = false
        if (current && (current.kind === ChatKind.GROUP || !seen.has(current.id))) {
          const index = list.findIndex((chat) => chat.id === current.id)
          try {
            const opened = await sessionApi.chat(current.id)
            if (index >= 0) list[index] = opened
            else list.push(opened)
            seen.add(current.id)
          } catch (cause) {
            removedSelected = cause instanceof ApiError && cause.status === 404
            if (removedSelected) {
              if (index >= 0) list.splice(index, 1)
              seen.delete(current.id)
            } else if (index >= 0) {
              list[index] = { ...list[index], members: current.members }
              fallback = { chatId: current.id, cached: 'members' }
            } else {
              list.push(current)
              seen.add(current.id)
              fallback = { chatId: current.id, cached: 'row' }
            }
          }
        }
        if (!activeRef.current || refreshGeneration !== refreshGenerationRef.current)
          return chatsRef.current
        const currentById = new Map(chatsRef.current.map((chat) => [chat.id, chat]))
        const installedFromPage = new Set<string>()
        const fresh = list
          .map((chat) => {
            const current = currentById.get(chat.id)
            if (
              current &&
              (appliedSummaryGenerationsRef.current.get(chat.id) ?? 0) > requestGeneration
            )
              return current
            const kept = withoutFencedPreview(chat, requestGeneration)
            if (kept !== chat) refetchFencedRef.current(chat.id)
            installedFromPage.add(chat.id)
            return withCurrentMembership(kept, requestGeneration, current)
          })
          .map(applyOptimisticRead)
          .filter(
            (chat) =>
              !removedChatRef.current.has(chat.id) ||
              removalGeneration === removalGenerationRef.current,
          )
        for (const chat of fresh) removedChatRef.current.delete(chat.id)
        const selectedLater =
          selectedIdRef.current !== current?.id
            ? chatsRef.current.find(
                (chat) =>
                  chat.id === selectedIdRef.current &&
                  !seen.has(chat.id) &&
                  !removedChatRef.current.has(chat.id),
              )
            : undefined
        const merged = full
          ? [...fresh, ...(selectedLater ? [selectedLater] : [])]
          : [
              ...fresh,
              ...chatsRef.current.filter(
                (chat) =>
                  !seen.has(chat.id) &&
                  !removedChatRef.current.has(chat.id) &&
                  !(removedSelected && chat.id === current?.id),
              ),
            ]
        merged.sort(compareChats)
        appliedDirectoryGenerationRef.current = requestGeneration
        for (const chat of fresh) {
          const cached = fallback?.chatId === chat.id ? fallback.cached : null
          if (!installedFromPage.has(chat.id) || cached === 'row') continue
          raiseGeneration(appliedSummaryGenerationsRef.current, chat.id, requestGeneration)
          if (cached !== 'members')
            raiseGeneration(membershipGenerationsRef.current, chat.id, requestGeneration)
        }
        chatsRef.current = merged
        refreshSuccessRef.current += 1
        setChats(merged)
        for (const chat of fresh) recordLatest(chat.id, chat.lastSequence)
        if (full || previouslyLoaded.length === 0) setNextChatCursor(cursor)
        onRefreshed(merged)
        setError(null)
        return merged
      } catch (cause) {
        if (activeRef.current && refreshGeneration === refreshGenerationRef.current)
          setError(cause instanceof Error ? cause.message : 'Could not load chats')
        return chatsRef.current
      } finally {
        if (activeRef.current && refreshGeneration === refreshGenerationRef.current)
          setLoading(false)
      }
    },
    [
      onRefreshed,
      recordLatest,
      selectedIdRef,
      sessionApi,
      setError,
      applyOptimisticRead,
      withoutFencedPreview,
    ],
  )

  const refreshChats = useCallback(
    (full = false, invalidated = false): Promise<Chat[]> => {
      const current = refreshRequestRef.current
      if (current) {
        if (invalidated || (full && !current.full)) current.phase = 'invalidated'
        current.full ||= full
        return current.promise
      }
      const request: NonNullable<typeof refreshRequestRef.current> = {
        promise: Promise.resolve(chatsRef.current),
        phase: 'refreshing',
        full,
      }
      const needsRefresh = () => request.phase === 'invalidated'
      refreshRequestRef.current = request
      request.promise = (async () => {
        let result: Chat[]
        do {
          request.phase = 'refreshing'
          result = await fetchChats(request.full)
        } while (refreshRequestRef.current === request && needsRefresh())
        return result
      })().finally(() => {
        if (refreshRequestRef.current === request) refreshRequestRef.current = null
      })
      return request.promise
    },
    [fetchChats],
  )

  const loadMoreChats = useCallback(async () => {
    if (!nextChatCursor || loadingMoreChats) return
    setLoadingMoreChats(true)
    const refreshGeneration = refreshGenerationRef.current
    const requestGeneration = ++requestGenerationRef.current
    try {
      const page = await sessionApi.chats(nextChatCursor)
      const firstPage = await sessionApi.chats()
      if (!activeRef.current || refreshGeneration !== refreshGenerationRef.current) return
      const byId = new Map(chatsRef.current.map((chat) => [chat.id, chat]))
      const fresh = new Map(page.chats.map((chat) => [chat.id, chat]))
      for (const chat of firstPage.chats) fresh.set(chat.id, chat)
      const applied: Chat[] = []
      for (const chat of fresh.values()) {
        if (
          removedChatRef.current.has(chat.id) ||
          requestGeneration < (appliedSummaryGenerationsRef.current.get(chat.id) ?? 0)
        )
          continue
        const existing = byId.get(chat.id)
        const merged = withCurrentMembership(
          { ...chat, members: existing?.members ?? chat.members },
          requestGeneration,
          existing,
        )
        const kept = withoutFencedPreview(merged, requestGeneration)
        if (kept !== merged) refetchFencedRef.current(chat.id)
        const updated = applyOptimisticRead(kept)
        byId.set(chat.id, updated)
        appliedSummaryGenerationsRef.current.set(chat.id, requestGeneration)
        if (!existing) raiseGeneration(membershipGenerationsRef.current, chat.id, requestGeneration)
        applied.push(updated)
      }
      const merged = [...byId.values()].sort(compareChats)
      chatsRef.current = merged
      setChats(merged)
      for (const chat of applied) recordLatest(chat.id, chat.lastSequence)
      setNextChatCursor(page.nextCursor)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load more chats')
    } finally {
      setLoadingMoreChats(false)
    }
  }, [
    loadingMoreChats,
    nextChatCursor,
    recordLatest,
    sessionApi,
    setError,
    applyOptimisticRead,
    withoutFencedPreview,
  ])

  useEffect(() => {
    const chat = chats.find((item) => item.id === selectedId)
    if (!chat || chat.kind !== ChatKind.GROUP || chat.members.length > 0) return
    let active = true
    void sessionApi
      .chat(chat.id)
      .then((opened) => {
        if (!active) return
        const next = chatsRef.current.map((item) =>
          item.id === opened.id ? { ...item, members: opened.members } : item,
        )
        chatsRef.current = next
        setChats(next)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [chats, selectedId, sessionApi])

  useEffect(() => {
    void refreshChats()
  }, [refreshChats])

  const listChats = useCallback(() => chatsRef.current, [])
  const beginRowRequest = useCallback(() => ++requestGenerationRef.current, [])
  const rememberChat = useCallback(
    (chat: Chat, requestGeneration?: number) => {
      const generation = requestGeneration ?? ++requestGenerationRef.current
      const existing = chatsRef.current.find((item) => item.id === chat.id)
      const applied = appliedSummaryGenerationsRef.current.get(chat.id) ?? 0
      const superseded = existing !== undefined && applied > generation
      const remembered = withCurrentMembership(
        existing && superseded
          ? {
              ...chat,
              lastMessage: existing.lastMessage,
              lastSequence: existing.lastSequence,
              unreadCount: existing.unreadCount,
              unreadCountCapped: existing.unreadCountCapped,
              unreadEstimated: existing.unreadEstimated,
              activityAt: existing.activityAt,
            }
          : withoutFencedPreview(chat, generation),
        generation,
        existing,
      )
      raiseGeneration(membershipGenerationsRef.current, chat.id, generation)
      if (!superseded)
        appliedSummaryGenerationsRef.current.set(chat.id, Math.max(applied, generation))
      const next = [
        applyOptimisticRead(remembered),
        ...chatsRef.current.filter((item) => item.id !== chat.id),
      ].sort(compareChats)
      chatsRef.current = next
      setChats(next)
      recordLatest(chat.id, remembered.lastSequence)
    },
    [recordLatest, applyOptimisticRead, withoutFencedPreview],
  )
  const applyMembership = useCallback(
    (chat: Chat, requestGeneration?: number) => {
      if (!chatsRef.current.some((item) => item.id === chat.id)) {
        rememberChat(chat, requestGeneration)
        return
      }
      const generation = requestGeneration ?? ++requestGenerationRef.current
      if ((membershipGenerationsRef.current.get(chat.id) ?? 0) > generation) return
      membershipGenerationsRef.current.set(chat.id, generation)
      const next = chatsRef.current.map((item) =>
        item.id === chat.id
          ? {
              ...item,
              name: chat.name,
              ownerId: chat.ownerId,
              members: chat.members,
              memberCount: chat.memberCount,
            }
          : item,
      )
      chatsRef.current = next
      setChats(next)
    },
    [rememberChat],
  )
  const installSummaries = useCallback(
    (summaries: RowSummary[], requestGeneration: number): SupersededSummary[] => {
      const superseded: SupersededSummary[] = []
      let next = chatsRef.current
      const installed: Chat[] = []
      for (const summary of summaries) {
        const existing = next.find((item) => item.id === summary.id)
        if (!existing || removedChatRef.current.has(summary.id)) continue
        if (requestGeneration < (appliedSummaryGenerationsRef.current.get(summary.id) ?? 0)) {
          superseded.push({ chatId: summary.id, lastSequence: summary.lastSequence })
          continue
        }
        appliedSummaryGenerationsRef.current.set(summary.id, requestGeneration)
        const updated = applyOptimisticRead(
          withoutFencedPreview(
            {
              ...existing,
              lastMessage: summary.lastMessage,
              lastSequence: summary.lastSequence,
              unreadCount: summary.unreadCount,
              unreadCountCapped: summary.unreadCountCapped,
              unreadEstimated: undefined,
              activityAt: summary.activityAt,
              pinnedRank: summary.pinnedRank,
              mutedUntil: summary.mutedUntil,
              mutedForever: summary.mutedForever,
              markedUnread: summary.markedUnread,
            },
            requestGeneration,
          ),
        )
        next = next.filter((item) => item.id !== summary.id)
        const index = next.findIndex((item) => compareChats(updated, item) < 0)
        next.splice(index < 0 ? next.length : index, 0, updated)
        installed.push(updated)
      }
      if (installed.length > 0) {
        chatsRef.current = next
        setChats(next)
        for (const chat of installed) recordLatest(chat.id, chat.lastSequence)
      }
      return superseded
    },
    [recordLatest, applyOptimisticRead, withoutFencedPreview],
  )
  const refreshChatSummary = useCallback(
    async (chatId: string) => {
      const generation = removalGenerationRef.current
      const requestGeneration = ++requestGenerationRef.current
      const chat = await sessionApi.chat(chatId)
      if (
        !activeRef.current ||
        generation !== removalGenerationRef.current ||
        requestGeneration < appliedDirectoryGenerationRef.current
      )
        return
      installSummaries([{ ...chat, id: chatId }], requestGeneration)
    },
    [sessionApi, installSummaries],
  )
  const discardSummaryResponses = useCallback((chatId: string) => {
    appliedSummaryGenerationsRef.current.set(chatId, ++requestGenerationRef.current)
  }, [])
  const refreshChatSummaries = useCallback(
    async (chatIds: string[]): Promise<SupersededSummary[]> => {
      if (chatIds.length === 0) return []
      const requestGeneration = ++requestGenerationRef.current
      const summaries = await sessionApi.chatSummaries(chatIds)
      if (!activeRef.current) return []
      return installSummaries(summaries, requestGeneration)
    },
    [sessionApi, installSummaries],
  )
  refetchFencedRef.current = (chatId) => void refreshChatSummary(chatId).catch(() => {})
  const markRead = useCallback(
    (chatId: string, through: string) => {
      const previous = optimisticReads.current.get(chatId)
      optimisticReads.current.delete(chatId)
      optimisticReads.current.set(chatId, {
        through:
          previous && BigInt(previous.through) > BigInt(through) ? previous.through : through,
        pending: true,
      })
      if (optimisticReads.current.size > 1000)
        optimisticReads.current.delete(optimisticReads.current.keys().next().value!)
      const next = chatsRef.current.map((chat) =>
        chat.id === chatId ? applyOptimisticRead(chat) : chat,
      )
      chatsRef.current = next
      setChats(next)
    },
    [applyOptimisticRead],
  )
  const settleRead = useCallback(
    (chatId: string, through?: string) => {
      const read = optimisticReads.current.get(chatId)
      if (read && through !== undefined && BigInt(through) >= BigInt(read.through))
        optimisticReads.current.set(chatId, { through, pending: false })
      else if (through === undefined) optimisticReads.current.delete(chatId)
      void refreshChatSummary(chatId).catch(() => {})
    },
    [refreshChatSummary],
  )
  const fencePreviews = useCallback(
    (chatId: string, cutoff: PreviewFence) => {
      const fence = previewFences.current.get(chatId) ?? {
        through: 0n,
        cleared: 0n,
        messageIds: new Set<string>(),
        generation: 0,
      }
      let advanced = false
      if (cutoff.cleared !== undefined && BigInt(cutoff.cleared) > fence.cleared) {
        fence.cleared = BigInt(cutoff.cleared)
        advanced = true
      }
      const through = [cutoff.through, cutoff.cleared]
        .filter((value): value is string => value !== undefined)
        .reduce(
          (highest, value) => (BigInt(value) > highest ? BigInt(value) : highest),
          fence.through,
        )
      if (through > fence.through) {
        fence.through = through
        advanced = true
      }
      for (const id of cutoff.messageIds ?? []) {
        if (fence.messageIds.has(id)) continue
        fence.messageIds.add(id)
        advanced = true
      }
      while (fence.messageIds.size > 500)
        fence.messageIds.delete(fence.messageIds.values().next().value!)
      previewFences.current.delete(chatId)
      previewFences.current.set(chatId, fence)
      if (previewFences.current.size > 1000)
        previewFences.current.delete(previewFences.current.keys().next().value!)
      if (!advanced) return
      fence.generation = ++requestGenerationRef.current
      appliedSummaryGenerationsRef.current.set(chatId, fence.generation)
      const shown = chatsRef.current.find((chat) => chat.id === chatId)?.lastMessage
      if (shown && fenced(chatId, shown.sequence, shown.id)) {
        const next = chatsRef.current.map((chat) =>
          chat.id === chatId ? { ...chat, lastMessage: null } : chat,
        )
        chatsRef.current = next
        setChats(next)
      }
      if (chatsRef.current.some((chat) => chat.id === chatId))
        void refreshChatSummary(chatId).catch(() => {})
    },
    [fenced, refreshChatSummary],
  )
  const settleEstimateLater = useCallback(
    (chatId: string) => {
      clearTimeout(estimateTimers.current.get(chatId))
      estimateTimers.current.set(
        chatId,
        setTimeout(() => {
          estimateTimers.current.delete(chatId)
          if (activeRef.current) void refreshChatSummary(chatId).catch(() => {})
        }, ESTIMATE_QUIET_MS),
      )
    },
    [refreshChatSummary],
  )
  const applyActivity = useCallback(
    (chatId: string, sequence: string, message: ActivityMessage, skipped?: number): boolean => {
      const existing = chatsRef.current.find((chat) => chat.id === chatId)
      if (!existing || removedChatRef.current.has(chatId)) return true
      if (BigInt(existing.lastSequence) >= BigInt(sequence)) return true
      if (fenced(chatId, sequence, message.messageId)) return false
      if (skipped === undefined && BigInt(existing.lastSequence) + 1n !== BigInt(sequence))
        return false
      const unread = existing.unreadCount ?? 0
      const fromOther = message.senderId !== userId
      const continuous = BigInt(existing.lastSequence) + 1n === BigInt(sequence)
      const estimated =
        Boolean(existing.unreadEstimated) ||
        (skipped ?? 0) > 0 ||
        (skipped !== undefined && !continuous)
      const counted =
        existing.unreadCountCapped && !estimated
          ? unread
          : unread + (fromOther ? 1 : 0) + (skipped ?? 0)
      if (!estimated && fromOther && !existing.unreadCountCapped && counted >= UNREAD_WINDOW)
        return false
      appliedSummaryGenerationsRef.current.set(chatId, ++requestGenerationRef.current)
      const updated = applyOptimisticRead({
        ...existing,
        lastSequence: sequence,
        activityAt: message.createdAt,
        unreadCount: Math.min(counted, UNREAD_WINDOW),
        unreadEstimated: estimated || undefined,
        lastMessage: {
          id: message.messageId,
          sequence,
          senderId: message.senderId,
          senderUsername: message.senderUsername,
          createdAt: message.createdAt,
          bodyPreview: message.preview,
          deleted: false,
        },
      })
      const next = chatsRef.current.filter((chat) => chat.id !== chatId)
      const index = next.findIndex((chat) => compareChats(updated, chat) < 0)
      next.splice(index < 0 ? next.length : index, 0, updated)
      chatsRef.current = next
      setChats(next)
      recordLatest(chatId, sequence)
      if (updated.unreadEstimated) {
        if (selectedIdRef.current === chatId) void refreshChatSummary(chatId).catch(() => {})
        else settleEstimateLater(chatId)
      }
      return true
    },
    [
      userId,
      recordLatest,
      applyOptimisticRead,
      fenced,
      selectedIdRef,
      refreshChatSummary,
      settleEstimateLater,
    ],
  )
  useEffect(() => {
    if (!selectedId || !chatsRef.current.find((chat) => chat.id === selectedId)?.unreadEstimated)
      return
    clearTimeout(estimateTimers.current.get(selectedId))
    estimateTimers.current.delete(selectedId)
    void refreshChatSummary(selectedId).catch(() => {})
  }, [selectedId, refreshChatSummary])
  const applyPreferences = useCallback((chatId: string, preferences: ChatPreferences) => {
    appliedSummaryGenerationsRef.current.set(chatId, ++requestGenerationRef.current)
    const next = chatsRef.current
      .map((chat) => (chat.id === chatId ? { ...chat, ...preferences } : chat))
      .sort(compareChats)
    chatsRef.current = next
    setChats(next)
  }, [])
  const applyPinnedOrder = useCallback((order: string[]) => {
    const generation = ++requestGenerationRef.current
    for (const chat of chatsRef.current)
      if (order.includes(chat.id) || chat.pinnedRank != null)
        appliedSummaryGenerationsRef.current.set(chat.id, generation)
    const next = withPinnedOrder(chatsRef.current, order)
    chatsRef.current = next
    setChats(next)
  }, [])
  const isRemoved = useCallback((chatId: string) => removedChatRef.current.has(chatId), [])
  const successfulRefreshes = useCallback(() => refreshSuccessRef.current, [])
  const removeChat = useCallback((chatId: string) => {
    removedChatRef.current.add(chatId)
    removalGenerationRef.current += 1
    const remaining = chatsRef.current.filter((chat) => chat.id !== chatId)
    chatsRef.current = remaining
    setChats(remaining)
    return remaining
  }, [])

  return {
    chats,
    loading,
    loadingMoreChats,
    hasMoreChats: nextChatCursor !== null,
    refreshChats,
    loadMoreChats,
    listChats,
    rememberChat,
    beginRowRequest,
    applyMembership,
    refreshChatSummary,
    refreshChatSummaries,
    discardSummaryResponses,
    applyActivity,
    fencePreviews,
    applyPreferences,
    applyPinnedOrder,
    markRead,
    settleRead,
    isRemoved,
    successfulRefreshes,
    removeChat,
  }
}
