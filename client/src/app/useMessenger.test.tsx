import { JSDOM } from 'jsdom'
import { act, StrictMode, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Chat } from '../entities/chat/model'
import type { Message } from '../entities/message/model'
import type { Session } from '../entities/session/model'
import { ChatKind, FrameType } from '../shared/api/generated/socket-vocabulary'
import { ChatPanel } from '../widgets/chat-panel/ChatPanel'
import { App } from './App'
import { TestSocket } from './TestSocket.fixtures'
import { useMessenger } from './useMessenger'

const userId = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const chatId = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const session: Session = { user: { id: userId, username: 'alice' }, deviceId: 'device' }
const recipient = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAX', username: 'bob' }
const direct = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FB0',
  kind: 'DIRECT',
  name: null,
  members: [session.user, recipient],
  memberCount: 2,
  lastSequence: '0',
}
const group = {
  id: chatId,
  kind: 'GROUP',
  name: 'Group',
  members: [],
  memberCount: 100,
  lastSequence: '0',
}
const onSessionRevoked = () => {}

let dom: JSDOM
let root: Root
let container: HTMLDivElement
let messenger: ReturnType<typeof useMessenger>
let sockets: TestSocket[]
let paths: string[]
let holdChatRequests: boolean
let holdSummaryRequests: boolean
let summaryRequests: (() => void)[]
let summaryBatches: string[][]
let failSummaries: number
let summaryFailureStatus: number
let summaryRetryAfter: string | null
let summaryAttemptsAt: number[]
let summarySequence: string
let pagedDirectory: boolean
let chatRequests: ((value: Response) => void)[]
let sessionRequests: ((value: Response) => void)[]
let logoutRequests: ((value: Response) => void)[]
let failChatRequest: boolean
let failHistoryRequest: boolean
let existingDirect: boolean
let failDirectLookup: boolean
let historyMessages: Message[]
let groupMemberCount: number
let groupMembers: Session['user'][]
let renderPanel: boolean
let fakeUnread: number
let unreadCapped: boolean
let holdReadRequests: boolean
let readRequests: ((value: Response) => void)[]
let readCalls: string[]
let memberSeq: string
let clearedThrough: string
let lastSummary: Chat['lastMessage']
let hidden: boolean
let deletionCalls: { chatId: string; requestId: string; scope: string; target: string }[]
let failDeletion: boolean
let markedUnread: boolean
let userSeq = 0
let pinFailures = 0
let stateMemberSeq: string | undefined
let stateRequests: { primary: boolean; fail?: boolean; release?: () => void }[] = []
let holdState = false
let unreadMarkCalls: string[]
let memberRemoved: boolean
let lookupFailures: number
let lookupCalls: number
let holdLookups: boolean
let lookupRequests: (() => void)[]

function snapshotFor(id: string) {
  return {
    snapshotSequence:
      historyMessages.filter((message) => message.chatId === id).at(-1)?.sequence ?? '0',
    mutationSeq: '0',
    visibilitySeq: memberSeq,
    clearedThroughSequence: clearedThrough,
    globalClearedThroughSequence: '0',
  }
}

function Harness() {
  const current = useMessenger(session, onSessionRevoked)
  useEffect(() => {
    messenger = current
  })
  const selected = current.chats.find((chat) => chat.id === current.selectedId)
  if (renderPanel)
    return (
      <ChatPanel
        chat={selected}
        currentUser={session.user}
        messages={selected ? (current.messages[selected.id] ?? []) : []}
        pending={current.pending}
        connection={current.connection}
        features={current.features}
        onSend={current.sendMessage}
        onRetry={current.retryMessage}
        onBack={current.closeChat}
        hasOlder={current.hasOlderMessages}
        hasNewer={current.hasNewerMessages}
        hasUnresolvedGap={current.hasUnresolvedGap}
        loadingOlder={current.loadingOlder}
        loadingNewer={current.loadingNewer}
        onLoadOlder={() => selected && void current.loadOlder(selected.id)}
        onLoadNewer={() => selected && void current.loadNewer(selected.id)}
        onJumpToLatest={() => selected && void current.showLatest(selected.id)}
        jumpRevision={current.jumpRevision}
        onViewPositionChange={(latest) =>
          selected && current.setAtLatestPosition(selected.id, latest)
        }
        readingLocation={current.location}
        locationRevision={current.locationRevision}
        onLocationChange={current.rememberLocation}
      />
    )
  return (
    <div>
      {current.chats.map((chat) => (
        <span key={chat.id}>{chat.name}</span>
      ))}
    </div>
  )
}

function chatCreated(socket: TestSocket, eventId: string) {
  socket.event({
    type: 'chat_created',
    version: 1,
    eventId,
    room: `user:${userId}`,
    epoch: 'epoch',
    streamId: '1-0',
    chatId,
    userSeq: String(++userSeq),
  })
}

async function renderMessenger() {
  await act(async () => {
    root.render(<Harness />)
  })
}

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  sockets = []
  paths = []
  holdChatRequests = false
  holdSummaryRequests = false
  summaryRequests = []
  summaryBatches = []
  failSummaries = 0
  summaryFailureStatus = 503
  summaryRetryAfter = null
  summaryAttemptsAt = []
  summarySequence = group.lastSequence
  pagedDirectory = false
  chatRequests = []
  sessionRequests = []
  logoutRequests = []
  failChatRequest = false
  failHistoryRequest = false
  existingDirect = false
  failDirectLookup = false
  historyMessages = []
  groupMemberCount = group.memberCount
  groupMembers = [session.user]
  renderPanel = false
  fakeUnread = 0
  unreadCapped = false
  holdReadRequests = false
  readRequests = []
  readCalls = []
  memberSeq = '0'
  clearedThrough = '0'
  hidden = false
  lastSummary = null
  deletionCalls = []
  failDeletion = false
  markedUnread = false
  unreadMarkCalls = []
  memberRemoved = false
  lookupFailures = 0
  lookupCalls = 0
  holdLookups = false
  lookupRequests = []
  vi.stubGlobal(
    'WebSocket',
    class extends TestSocket {
      constructor() {
        super()
        sockets.push(this)
      }
    },
  )
  vi.stubGlobal('fetch', async (input: string, options?: RequestInit) => {
    const url = new URL(input, 'http://localhost')
    const path = url.pathname
    paths.push(path)
    const requestedChat = path.split('/chats/')[1]?.split('/')[0] ?? chatId
    const metadata = snapshotFor(requestedChat)
    if (path.endsWith('/deletions')) {
      const body = JSON.parse(String(options?.body))
      deletionCalls.push({ chatId: requestedChat, ...body })
      if (failDeletion) return Response.json({ message: 'Unavailable' }, { status: 403 })
      return Response.json({
        operationId: body.requestId,
        scope: body.scope,
        target: body.target,
        clearedThroughSequence: '0',
        seq: '0',
        visibilitySeq: '1',
        state: 'COMPLETED',
        deletedRows: '0',
      })
    }
    if (path.endsWith('/unread-mark')) {
      unreadMarkCalls.push(options?.method ?? 'GET')
      markedUnread = options?.method === 'PUT'
      return Response.json({
        chatId: requestedChat,
        pinnedRank: null,
        mutedUntil: null,
        mutedForever: false,
        markedUnread,
      })
    }
    if (path.endsWith('/pins') && pinFailures > 0) {
      pinFailures -= 1
      return Response.json({ message: 'Unavailable' }, { status: 503 })
    }
    if (path.endsWith('/pins'))
      return Response.json({
        pins: [],
        totalCount: 0,
        pinnedMessageIds: [],
        nextBeforeSequence: null,
      })
    if (path.endsWith('/visibility')) return Response.json({ ...metadata, hidden })
    if (path.endsWith('/state')) {
      const request: (typeof stateRequests)[number] = { primary: !url.searchParams.has('minSeq') }
      stateRequests.push(request)
      if (holdState) await new Promise<void>((resolve) => (request.release = resolve))
      if (request.fail) return Response.json({ message: 'Unavailable' }, { status: 503 })
    }
    if (path.endsWith('/state'))
      return Response.json({
        lastSeq: metadata.snapshotSequence,
        pinsSeq: '0',
        mutationFloor: '0',
        mutationSeq: metadata.mutationSeq,
        memberSeq: stateMemberSeq ?? metadata.visibilitySeq,
        visibilitySeq: metadata.visibilitySeq,
        memberPinsSeq: '0',
        clearedThroughSequence: metadata.clearedThroughSequence,
        globalClearedThroughSequence: metadata.globalClearedThroughSequence,
        hidden,
        ownReadThrough: readCalls.at(-1) ?? '0',
        otherReadThrough: '0',
        userSeq: '0',
      })
    if (path.endsWith('/changes'))
      return Response.json({
        ...metadata,
        changes: [],
        lastSeq: '0',
        nextSeq: '0',
        resetRequired: false,
      })
    if (path.endsWith('/resolve')) {
      const { messageIds } = JSON.parse(String(options?.body)) as { messageIds: string[] }
      return Response.json({
        ...metadata,
        messages: historyMessages.filter(
          (message) =>
            messageIds.includes(message.id) && BigInt(message.sequence) > BigInt(clearedThrough),
        ),
      })
    }
    if (path.endsWith('/reads')) {
      if (options?.method === 'POST') {
        const { throughSequence } = JSON.parse(String(options.body)) as { throughSequence: string }
        readCalls.push(throughSequence)
        if (holdReadRequests) return new Promise<Response>((resolve) => readRequests.push(resolve))
        return Response.json({
          throughSequence,
          readAt: new Date().toISOString(),
          serverTime: new Date().toISOString(),
        })
      }
      return Response.json({
        throughSequence: readCalls.at(-1) ?? '0',
        maxOtherReadSequence: '0',
        serverTime: new Date().toISOString(),
      })
    }
    if (path.endsWith('/session'))
      return new Promise<Response>((resolve) => {
        sessionRequests.push(resolve)
      })
    if (path.endsWith('/logout'))
      return new Promise<Response>((resolve) => {
        logoutRequests.push(resolve)
      })
    if (path.endsWith('/ws-ticket'))
      return Response.json({
        token: 'header.claims.signature',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      })
    if (path.endsWith(`/chats/direct/${recipient.id}`))
      return failDirectLookup
        ? Response.json({ message: 'User not found' }, { status: 404 })
        : Response.json({ recipient, chat: existingDirect ? direct : null })
    if (path.endsWith('/messages')) {
      if (failHistoryRequest) {
        failHistoryRequest = false
        return Response.json({ message: 'Unavailable' }, { status: 403 })
      }
      const after = new URL(input, 'http://localhost').searchParams.get('afterSeq')
      const before = new URL(input, 'http://localhost').searchParams.get('beforeSeq')
      const eligible = historyMessages.filter(
        (message) =>
          path.endsWith(`/chats/${message.chatId}/messages`) &&
          (after === null || BigInt(message.sequence) > BigInt(after)) &&
          (before === null || BigInt(message.sequence) < BigInt(before)) &&
          BigInt(message.sequence) > BigInt(clearedThrough),
      )
      const messages = after === null ? eligible.slice(-50) : eligible.slice(0, 50)
      const hasMore = eligible.length > messages.length
      return Response.json({
        messages,
        ...metadata,
        coverageAfterSequence:
          after ??
          (hasMore && messages.length ? (BigInt(messages[0].sequence) - 1n).toString() : '0'),
        coverageThroughSequence:
          after !== null && hasMore
            ? messages.at(-1)!.sequence
            : before === null
              ? metadata.snapshotSequence
              : (BigInt(before) - 1n).toString(),
        nextSequence:
          after === null
            ? (messages[0]?.sequence ?? '0')
            : hasMore
              ? messages.at(-1)!.sequence
              : metadata.snapshotSequence,
        hasMore,
      })
    }
    if (path.endsWith('/chats/summaries')) {
      summaryAttemptsAt.push(Date.now())
      if (failSummaries > 0) {
        failSummaries -= 1
        return Response.json(
          { message: 'Unavailable' },
          {
            status: summaryFailureStatus,
            headers: summaryRetryAfter ? { 'Retry-After': summaryRetryAfter } : {},
          },
        )
      }
      const { chatIds } = JSON.parse(String(options?.body)) as { chatIds: string[] }
      summaryBatches.push(chatIds)
      const summaries = chatIds
        .filter((id) => id === chatId)
        .map((id) => ({
          id,
          lastSequence: summarySequence,
          lastMessage: lastSummary,
          unreadCount: fakeUnread,
          unreadCountCapped: false,
          mutedForever: false,
          markedUnread,
        }))
      if (holdSummaryRequests)
        return new Promise<Response>((resolve) => {
          summaryRequests.push(() => resolve(Response.json({ summaries })))
        })
      return Response.json({ summaries })
    }
    if (path.endsWith(`/chats/${chatId}`)) {
      lookupCalls += 1
      const removed = memberRemoved
      const failed = lookupFailures > 0
      if (failed) lookupFailures -= 1
      if (holdLookups) await new Promise<void>((resolve) => lookupRequests.push(resolve))
      if (failed) return Response.json({ message: 'Unavailable' }, { status: 503 })
      if (removed) return Response.json({ message: 'Not found' }, { status: 404 })
      const summary = {
        ...group,
        lastMessage: lastSummary,
        markedUnread,
        unreadCount: fakeUnread,
        memberCount: groupMemberCount,
        members: groupMembers,
      }
      if (holdSummaryRequests)
        return new Promise<Response>((resolve) => {
          summaryRequests.push(() => resolve(Response.json(summary)))
        })
      return Response.json(summary)
    }
    if (path.endsWith('/chats')) {
      if (failChatRequest) {
        failChatRequest = false
        return Response.json({ message: 'Unavailable' }, { status: 403 })
      }
      if (holdChatRequests)
        return new Promise<Response>((resolve) => {
          chatRequests.push(resolve)
        })
      if (pagedDirectory)
        return Response.json(
          url.searchParams.get('cursor') === 'second'
            ? {
                chats: hidden
                  ? []
                  : [
                      {
                        ...group,
                        lastSequence: '1',
                        lastMessage: lastSummary,
                        activityAt: '2026-01-01T00:00:00Z',
                      },
                    ],
                nextCursor: null,
              }
            : {
                chats: Array.from({ length: 100 }, (_, index) => ({
                  ...group,
                  id: `01BX5ZZKBKACTAV9WEVGEM${String(index).padStart(4, '0')}`,
                  activityAt: '2026-02-01T00:00:00Z',
                })),
                nextCursor: 'second',
              },
        )
      return Response.json({
        chats:
          hidden || memberRemoved
            ? []
            : [
                {
                  ...group,
                  markedUnread,
                  unreadCount: fakeUnread,
                  unreadCountCapped: unreadCapped,
                  memberCount: groupMemberCount,
                  lastSequence: snapshotFor(chatId).snapshotSequence,
                },
              ],
        nextCursor: null,
      })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  dom.window.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('messenger request coordination', () => {
  it('jumps into a cached latest window that skips a hidden sequence', async () => {
    historyMessages = Array.from({ length: 100 }, (_, index) => ({
      id: String(index + 1).padStart(26, '0'),
      chatId,
      senderId: recipient.id,
      sequence: String(index + 1),
      body: `Message ${index + 1}`,
      createdAt: '2026-11-04T10:00:00Z',
    })).filter((message) => message.sequence !== '90')
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => sockets[0].open())
    const fetch = globalThis.fetch
    const around: string[] = []
    vi.stubGlobal('fetch', (input: string, options?: RequestInit) => {
      if (!input.includes('/messages/around')) return fetch(input, options)
      const anchor = new URL(input, 'http://localhost').searchParams.get('messageId')!
      around.push(anchor)
      const index = historyMessages.findIndex((message) => message.id === anchor)
      const messages = index < 50 ? historyMessages.slice(0, 50) : historyMessages.slice(-50)
      return Promise.resolve(
        Response.json({
          ...snapshotFor(chatId),
          messages,
          anchorMessageId: anchor,
          hasOlder: index >= 50,
          hasNewer: index < 50,
          coverageAfterSequence: (BigInt(messages[0].sequence) - 1n).toString(),
          coverageThroughSequence: messages.at(-1)!.sequence,
        }),
      )
    })
    await act(async () => messenger.features.jumpToMessage(historyMessages[0].id, false))
    expect(messenger.detached).toBe(true)
    const target = historyMessages.find((message) => message.sequence === '95')!
    await act(async () => messenger.features.jumpToMessage(target.id, false))
    expect(messenger.messages[chatId].some((message) => message.id === target.id)).toBe(true)
    expect(messenger.features.reveal?.messageId).toBe(target.id)
    expect(messenger.error).toBeNull()
  })

  it.each(['quote navigation', 'location restore'] as const)(
    'keeps the latest window when an accepted send supersedes delayed %s',
    async (navigation) => {
      historyMessages = Array.from({ length: 100 }, (_, index) => ({
        id: String(index + 1).padStart(26, '0'),
        chatId,
        senderId: recipient.id,
        sequence: String(index + 1),
        body: `Message ${index + 1}`,
        createdAt: '2026-11-04T10:00:00Z',
      }))
      window.history.replaceState(null, '', `/groups/${chatId}`)
      await renderMessenger()
      await act(async () => sockets[0].open())
      const latest = messenger.messages[chatId]
      expect(latest[0].sequence).toBe('51')
      const fetch = globalThis.fetch
      let release!: (response: Response) => void
      const around = new Promise<Response>((resolve) => {
        release = resolve
      })
      const requests: string[] = []
      vi.stubGlobal('fetch', (input: string, options?: RequestInit) => {
        requests.push(input)
        return input.includes('/messages/around') ? around : fetch(input, options)
      })
      let jump: Promise<void> | undefined
      if (navigation === 'quote navigation') {
        await act(async () => {
          jump = messenger.features.jumpToMessage(historyMessages[0].id, false)
        })
      } else {
        await act(async () => messenger.closeChat())
        messenger.rememberLocation(chatId, {
          messageId: historyMessages[0].id,
          sequence: '1',
          offsetPx: -17,
          atLatest: false,
        })
        await act(async () => messenger.selectChat(chatId))
      }
      expect(requests.filter((path) => path.includes('/messages/around'))).toHaveLength(1)
      expect(messenger.detached).toBe(false)
      expect(messenger.hasNewerMessages).toBe(false)
      const revision = messenger.locationRevision
      const windowBeforeSend = messenger.messages[chatId]
      requests.length = 0
      await act(async () => {
        expect(messenger.sendMessage(chatId, 'Stay at latest')).toBe(true)
      })
      expect(requests).toEqual([])
      await act(async () => {
        release(
          Response.json({
            ...snapshotFor(chatId),
            messages: historyMessages.slice(0, 50),
            anchorMessageId: historyMessages[0].id,
            hasOlder: false,
            hasNewer: true,
            coverageAfterSequence: '0',
            coverageThroughSequence: '50',
          }),
        )
        await jump
      })
      expect(messenger.messages[chatId]).toEqual(windowBeforeSend)
      expect(messenger.detached).toBe(false)
      expect(messenger.hasNewerMessages).toBe(false)
      expect(messenger.locationRevision).toBe(revision)
      expect(messenger.features.reveal).toBeNull()
      expect(messenger.pending).toEqual([
        expect.objectContaining({ chatId, body: 'Stay at latest', status: 'sending' }),
      ])
      expect(messenger.error).toBeNull()
      expect(readCalls).toEqual([])
    },
  )

  it('clears the selected badge immediately while a read request waits and resists a stale summary', async () => {
    vi.useFakeTimers()
    fakeUnread = 4
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => sockets[0].open())
    expect(messenger.chats.find((chat) => chat.id === chatId)?.unreadCount).toBe(4)
    holdReadRequests = true
    await act(async () => messenger.features.readThrough('1'))
    expect(readRequests).toHaveLength(1)
    expect(messenger.chats.find((chat) => chat.id === chatId)?.unreadCount).toBe(0)
    await act(async () => {
      sockets[0].event({
        type: 'reads_changed',
        version: 1,
        eventId: recipient.id,
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '1-0',
        chatId,
      })
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.unreadCount).toBe(0)
    fakeUnread = 0
    holdReadRequests = false
    await act(async () =>
      readRequests[0](
        Response.json({
          throughSequence: '1',
          readAt: new Date().toISOString(),
          serverTime: new Date().toISOString(),
        }),
      ),
    )
    expect(messenger.chats.find((chat) => chat.id === chatId)?.unreadCount).toBe(0)
  })

  it('clears an unopened group badge on another device read hint through the account room', async () => {
    vi.useFakeTimers()
    fakeUnread = 9
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    fakeUnread = 0
    paths = []
    stateMemberSeq = '1'
    await act(async () => {
      sockets[0].event({
        type: 'reads_changed',
        version: 1,
        eventId: recipient.id,
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '1-0',
        chatId,
        memberSeq: '1',
      })
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.unreadCount).toBe(0)
    expect(paths.some((path) => path.endsWith('/messages'))).toBe(false)
  })

  it("leaves the chat-list row alone when another member's read reaches the group room", async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    paths = []
    await act(async () => {
      sockets[0].event({
        type: 'reads_changed',
        version: 1,
        eventId: recipient.id,
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '1-0',
        chatId,
      })
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(paths.filter((path) => path.endsWith(`/chats/${chatId}`))).toHaveLength(0)
  })

  it('keeps an unread mark made while the chat stays selected and clears it on the next opening', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.selectChat(chatId)
      await vi.advanceTimersByTimeAsync(100)
    })
    const chat = () => messenger.chats.find((item) => item.id === chatId)!
    await act(async () => {
      await messenger.markChatUnread(chat(), true)
    })
    await act(async () => {
      sockets[0].event({
        type: 'chat_preferences_changed',
        version: 1,
        eventId: recipient.id,
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '1-0',
        chatId,
      })
      await vi.advanceTimersByTimeAsync(2500)
      await messenger.refreshChats(true, true)
    })
    expect(chat().markedUnread).toBe(true)
    expect(unreadMarkCalls).toEqual(['PUT'])
    await act(async () => messenger.closeChat())
    await act(async () => {
      messenger.selectChat(chatId)
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(unreadMarkCalls).toEqual(['PUT', 'DELETE'])
    expect(chat().markedUnread).toBe(false)
  })

  it.each(['RATE_LIMITED', 'ROOM_LIMIT', 'DEPENDENCY_UNAVAILABLE', 'PUBLISH_FAILED'])(
    'silently retries %s sends with their original request ID',
    async (code) => {
      vi.useFakeTimers()
      await renderMessenger()
      await act(async () => {
        sockets[0].open()
        messenger.sendMessage(chatId, 'Keep waiting')
      })
      const sends = () =>
        sockets[0].sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'send')
      const requestId = sends()[0].requestId
      await act(async () => sockets[0].event({ type: 'error', version: 1, requestId, code }))
      expect(messenger.pending[0].status).toBe('sending')
      expect(messenger.error).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(sends().map((send) => send.requestId)).toEqual([requestId, requestId])
      expect(messenger.error).toBeNull()
    },
  )

  it('sends to two chats independently and holds each chat successor until its SQL result', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.sendMessage(chatId, 'Group first')
      messenger.sendMessage(chatId, 'Group second')
      messenger.sendMessage(`draft:${recipient.id}`, 'Direct first')
      await vi.advanceTimersByTimeAsync(200)
    })
    const sends = () =>
      sockets[0].sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'send')
    expect(sends().map((send) => send.body)).toEqual(['Group first', 'Direct first'])
    expect(sends()[1]).toEqual({
      type: 'send',
      version: 1,
      recipientId: recipient.id,
      requestId: messenger.pending[2].requestId,
      body: 'Direct first',
    })
    const groupFirst = sends()[0].requestId
    await act(async () => {
      sockets[0].event({ type: 'queued', version: 1, requestId: groupFirst, chatId })
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(messenger.pending.map((send) => send.status)).toEqual(['queued', 'sending', 'sending'])
    expect(sends()).toHaveLength(2)
    await act(async () => {
      sockets[0].event({
        type: 'message_saved',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FC0',
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '1-0',
        chatId,
        requestId: groupFirst,
        messageId: '00000000000000000000000001',
        sequence: '1',
        senderId: userId,
        body: 'Group first',
        createdAt: '2026-11-04T10:00:00Z',
      })
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(sends().map((send) => send.body)).toEqual([
      'Group first',
      'Direct first',
      'Group second',
    ])
  })

  it('keeps draft sends ahead of the direct chat the directory reveals before the first save', async () => {
    vi.useFakeTimers()
    holdChatRequests = true
    window.history.replaceState(null, '', `/users/${recipient.id}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      chatRequests[0](Response.json({ chats: [], nextCursor: null }))
    })
    await act(async () => {
      messenger.sendMessage(`draft:${recipient.id}`, 'Draft first')
      messenger.sendMessage(`draft:${recipient.id}`, 'Draft second')
      await vi.advanceTimersByTimeAsync(200)
    })
    await act(async () => {
      sockets[0].event({
        type: 'chat_created',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FC1',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '1-0',
        chatId: direct.id,
        userSeq: String(++userSeq),
      })
    })
    await act(async () => {
      chatRequests[1](Response.json({ chats: [direct], nextCursor: null }))
    })
    expect(messenger.selectedId).toBe(direct.id)
    await act(async () => {
      messenger.sendMessage(direct.id, 'Chat third')
      await vi.advanceTimersByTimeAsync(1000)
    })
    const sends = () =>
      sockets[0].sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'send')
    expect(sends().map((send) => send.body)).toEqual(['Draft first'])
    await act(async () => {
      sockets[0].event({
        type: 'message_saved',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FC2',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '2-0',
        chatId: direct.id,
        requestId: sends()[0].requestId,
        messageId: '00000000000000000000000001',
        sequence: '1',
        senderId: userId,
        body: 'Draft first',
        createdAt: '2026-11-04T10:00:00Z',
      })
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(sends().map((send) => send.body)).toEqual(['Draft first', 'Draft second'])
    expect(sends()[1]).toMatchObject({ recipientId: recipient.id })
    expect(sends()[1]).not.toHaveProperty('chatId')
  })

  it('keeps draft sends ahead of a direct chat opened from its recipient link', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/users/${recipient.id}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.sendMessage(`draft:${recipient.id}`, 'Draft first')
      messenger.sendMessage(`draft:${recipient.id}`, 'Draft second')
      await vi.advanceTimersByTimeAsync(200)
    })
    existingDirect = true
    await act(async () => {
      window.history.replaceState(null, '', `/groups/${chatId}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
      await vi.advanceTimersByTimeAsync(100)
    })
    await act(async () => {
      window.history.replaceState(null, '', `/users/${recipient.id}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(messenger.selectedId).toBe(direct.id)
    await act(async () => {
      messenger.sendMessage(direct.id, 'Chat third')
      await vi.advanceTimersByTimeAsync(1000)
    })
    const sends = () =>
      sockets[0].sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'send')
    expect(sends().map((send) => send.body)).toEqual(['Draft first'])
  })

  it('watches loaded direct peers once, applies transitions and restores the watch after reconnect', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => sockets[0].open())
    const presenceFrames = (socket: (typeof sockets)[number]) =>
      socket.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'watch_presence')
    expect(presenceFrames(sockets[0])[0]).toMatchObject({ reset: true })
    await act(async () => {
      messenger.updateChat({ ...direct, kind: ChatKind.DIRECT })
      messenger.watchSidebarPeers([direct.id, chatId])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1750)
    })
    expect(presenceFrames(sockets[0]).at(-1)).toEqual({
      type: 'watch_presence',
      version: 1,
      add: [recipient.id],
      remove: [],
    })
    expect(
      sockets[0].sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'watch'),
    ).toEqual([
      {
        type: 'watch',
        version: 1,
        requestId: expect.any(String),
        mode: 'latest',
        window: 1000,
        channels: [`group:${chatId}:latest`],
      },
    ])
    await act(async () =>
      sockets[0].event({
        type: 'presence',
        version: 1,
        statuses: [{ userId: recipient.id, online: true }],
      }),
    )
    expect(messenger.presence.getSnapshot().statuses.get(recipient.id)).toEqual({
      userId: recipient.id,
      online: true,
    })
    await act(async () => {
      sockets[0].close()
      await vi.advanceTimersByTimeAsync(2000)
      sockets[1].open()
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(presenceFrames(sockets[1])[0]).toEqual({
      type: 'watch_presence',
      version: 1,
      reset: true,
      add: [recipient.id],
    })
  })

  it('coalesces received live hints into a fresh summary with the group sender username', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    lastSummary = {
      id: recipient.id,
      sequence: '7',
      senderId: recipient.id,
      senderUsername: 'katya',
      createdAt: '2026-11-04T10:00:00Z',
      bodyPreview: 'Хорошо',
      deleted: false,
    }
    paths = []
    await act(async () => {
      for (let index = 1; index <= 3; index++)
        sockets[0].event({
          type: 'latest',
          version: 1,
          items: [
            {
              channel: `group:${chatId}:latest`,
              data: { chatId, sequence: String(index) },
              skipped: 0,
            },
          ],
        })
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toEqual(lastSummary)
    expect(summaryBatches).toEqual([[chatId]])
    expect(paths.filter((path) => path.endsWith(`/chats/${chatId}`))).toHaveLength(0)
    expect(messenger.selectedId).toBeNull()
  })

  function latestItem(
    sequence: string,
    skipped = 0,
    senderId = recipient.id,
    messageId = '01BX5ZZKBKACTAV9WEVGEMMVRZ',
  ) {
    return {
      type: 'latest',
      version: 1,
      items: [
        {
          channel: `group:${chatId}:latest`,
          data: {
            chatId,
            sequence,
            messageId,
            senderId,
            senderUsername: 'katya',
            createdAt: '2026-11-19T10:00:00Z',
            preview: 'Хорошо',
          },
          skipped,
        },
      ],
    }
  }

  it('shows a latest group preview without fetching the row when nothing was skipped', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    const next = String(BigInt(row.lastSequence) + 1n)
    paths = []
    await act(async () => {
      sockets[0].event(latestItem(next))
      sockets[0].event(latestItem(next))
      await vi.advanceTimersByTimeAsync(6000)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      lastSequence: next,
      unreadCount: (row.unreadCount ?? 0) + 1,
      lastMessage: {
        id: '01BX5ZZKBKACTAV9WEVGEMMVRZ',
        senderUsername: 'katya',
        bodyPreview: 'Хорошо',
      },
    })
    expect(paths.filter((path) => path.endsWith(`/chats/${chatId}`))).toHaveLength(0)
  })

  it('treats a latest item that jumps over unseen sequences as an estimate to reconcile', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    paths = []
    await act(async () => sockets[0].event(latestItem(String(BigInt(row.lastSequence) + 5n))))
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      unreadCount: (row.unreadCount ?? 0) + 1,
      unreadEstimated: true,
      lastMessage: { bodyPreview: 'Хорошо' },
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100)
    })
    expect(paths.filter((path) => path.endsWith('/chats/summaries'))).toHaveLength(1)
  })

  it('adds skipped values to a capped unread estimate and fetches the exact row after five quiet seconds', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    paths = []
    await act(async () => {
      sockets[0].event(latestItem(String(BigInt(row.lastSequence) + 10n), 4))
      await vi.advanceTimersByTimeAsync(4000)
      sockets[0].event(latestItem(String(BigInt(row.lastSequence) + 400n), 300))
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      unreadCount: 256,
      unreadEstimated: true,
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4900)
    })
    expect(paths.filter((path) => path.endsWith('/chats/summaries'))).toHaveLength(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(paths.filter((path) => path.endsWith('/chats/summaries'))).toHaveLength(1)
    expect(messenger.chats.find((chat) => chat.id === chatId)?.unreadEstimated).toBeFalsy()
  })

  it('adds skipped values to a server-capped row as an estimate', async () => {
    vi.useFakeTimers()
    unreadCapped = true
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    expect(row).toMatchObject({ unreadCount: 0, unreadCountCapped: true })
    await act(async () => sockets[0].event(latestItem(String(BigInt(row.lastSequence) + 3n), 2)))
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      unreadCount: 3,
      unreadEstimated: true,
    })
  })

  it('fetches the exact unread count when an estimated row opens', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    await act(async () => sockets[0].event(latestItem(String(BigInt(row.lastSequence) + 3n), 2)))
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      unreadCount: (row.unreadCount ?? 0) + 3,
      unreadEstimated: true,
    })
    paths = []
    await act(async () => {
      messenger.selectChat(chatId)
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(paths.filter((path) => path.endsWith(`/chats/${chatId}`)).length).toBeGreaterThanOrEqual(
      1,
    )
  })

  it('never shows a latest preview at or below a personal cutoff and refetches the row instead', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    const cleared = String(BigInt(row.lastSequence) + 20n)
    await act(async () =>
      sockets[0].event({
        type: 'history_changed',
        version: 1,
        eventId: '01BX5ZZKBKACTAV9WEVGEMMVS9',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '9-0',
        chatId,
        sequence: cleared,
        memberSeq: '4',
      }),
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    lastSummary = null
    paths = []
    await act(async () => {
      sockets[0].event(latestItem(String(BigInt(row.lastSequence) + 15n)))
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).not.toBe(
      'Хорошо',
    )
    expect(paths.filter((path) => path.endsWith('/chats/summaries'))).toHaveLength(1)
    paths = []
    await act(async () => {
      sockets[0].event(latestItem(String(BigInt(cleared) + 1n)))
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).toBe(
      'Хорошо',
    )
    expect(paths.filter((path) => path.endsWith('/chats/summaries'))).toHaveLength(0)
  })

  function staleItem(skipped = 0) {
    return {
      type: 'latest',
      version: 1,
      items: [{ channel: `group:${chatId}:latest`, stale: true, skipped }],
    }
  }

  const edited = {
    id: '01BX5ZZKBKACTAV9WEVGEMMVRZ',
    sequence: '7',
    senderId: recipient.id,
    senderUsername: 'katya',
    createdAt: '2026-11-19T10:00:00Z',
    bodyPreview: 'Edited quietly',
    deleted: false,
  }

  it('repairs a row after a quiet stale item without adding skipped values to unread', async () => {
    vi.useFakeTimers()
    fakeUnread = 2
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    await act(async () => sockets[0].event(latestItem('1')))
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).toBe(
      'Хорошо',
    )
    lastSummary = edited
    paths = []
    await act(async () => {
      sockets[0].event(staleItem(4))
      sockets[0].event(staleItem())
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      unreadCount: 3,
      lastMessage: { bodyPreview: 'Хорошо' },
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.unreadEstimated).toBeFalsy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      lastMessage: edited,
      unreadCount: 2,
    })
    expect(summaryBatches).toEqual([[chatId]])
    expect(paths.filter((path) => path.endsWith(`/chats/${chatId}`))).toHaveLength(0)
  })

  it('repairs a deleted latest preview after reauthorization without a later message', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    await act(async () => sockets[0].event(latestItem('1')))
    lastSummary = null
    await act(async () => {
      sockets[0].event(staleItem(0))
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toBeNull()
    expect(summaryBatches).toEqual([[chatId]])
  })

  it('fetches again when a stale item arrives while a repair is in flight', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    holdSummaryRequests = true
    lastSummary = { ...edited, bodyPreview: 'First edit' }
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryRequests).toHaveLength(1)
    lastSummary = edited
    await act(async () => {
      sockets[0].event(staleItem())
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(summaryRequests).toHaveLength(1)
    await act(async () => {
      summaryRequests[0]()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).not.toBe(
      'First edit',
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryRequests).toHaveLength(2)
    await act(async () => {
      summaryRequests[1]()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toEqual(edited)
    expect(summaryBatches).toEqual([[chatId], [chatId]])
  })

  it('discards a repair in flight when the latest channel is revoked', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    await act(async () => sockets[0].event(latestItem('1')))
    holdSummaryRequests = true
    lastSummary = edited
    summarySequence = '9'
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryRequests).toHaveLength(1)
    holdChatRequests = true
    await act(async () => {
      sockets[0].event({
        type: 'unsubscribed',
        version: 1,
        channel: `group:${chatId}:latest`,
        reason: 'revoked',
      })
      summaryRequests[0]()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(chatRequests.length).toBeGreaterThan(0)
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).toBe(
      'Хорошо',
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(summaryBatches).toHaveLength(1)
  })

  it('discards a repair in flight when the open stream reports a shared history change', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    await act(async () => sockets[0].event(latestItem('1')))
    holdSummaryRequests = true
    lastSummary = { ...edited, bodyPreview: 'Before deletion' }
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryRequests).toHaveLength(1)
    lastSummary = null
    holdChatRequests = true
    await act(async () => {
      sockets[0].event({
        type: 'history_changed',
        version: 1,
        eventId: '01BX5ZZKBKACTAV9WEVGEMMVT1',
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '7-0',
        chatId,
        sequence: '2',
        seq: '2',
      })
      summaryRequests[0]()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).not.toBe(
      'Before deletion',
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryRequests).toHaveLength(2)
    await act(async () => {
      summaryRequests[1]()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toBeNull()
  })

  it('does not retry a repair the server rejected', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    failSummaries = 5
    summaryFailureStatus = 400
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(20000)
    })
    expect(failSummaries).toBe(4)
  })

  it('holds repair retries and new repairs until a long Retry-After passes', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    failSummaries = 1
    summaryFailureStatus = 429
    summaryRetryAfter = '60'
    lastSummary = edited
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryAttemptsAt).toHaveLength(1)
    const limitedAt = summaryAttemptsAt[0]
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(limitedAt + 59999 - Date.now())
    })
    expect(summaryAttemptsAt).toHaveLength(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(summaryAttemptsAt).toEqual([limitedAt, limitedAt + 60000])
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toEqual(edited)
  })

  it('retries a failed repair without another socket event', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    failSummaries = 5
    lastSummary = edited
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(20000)
    })
    expect(failSummaries).toBe(0)
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toEqual(edited)
  })

  it('refreshes every loaded row once when the repair queue overflows', async () => {
    vi.useFakeTimers()
    pagedDirectory = true
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      await messenger.loadMoreChats()
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toBeNull()
    lastSummary = edited
    const channels = Array.from(
      { length: 101 },
      (_, index) => `group:01BX5ZZKBKACTAV9WEVGEM${String(index).padStart(4, '0')}:latest`,
    )
    paths = []
    await act(async () => {
      sockets[0].event({
        type: 'latest',
        version: 1,
        items: channels.slice(0, 100).map((channel) => ({ channel, stale: true, skipped: 0 })),
      })
      expect(paths.filter((path) => path.endsWith('/chats'))).toHaveLength(0)
      sockets[0].event({
        type: 'latest',
        version: 1,
        items: [
          { channel: channels[100], stale: true, skipped: 0 },
          { channel: `group:${chatId}:latest`, stale: true, skipped: 0 },
        ],
      })
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(paths.filter((path) => path.endsWith('/chats')).length).toBeLessThanOrEqual(4)
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage).toEqual(edited)
  })

  it('does not let a repair requested before removal restore the row or its preview', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    holdSummaryRequests = true
    lastSummary = edited
    await act(async () => {
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryRequests).toHaveLength(1)
    memberRemoved = true
    await act(async () => {
      sockets[0].event({
        type: 'member_removed',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FAZ',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '3-0',
        chatId,
        memberId: userId,
        userSeq: String(++userSeq),
      })
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(false)
    await act(async () => {
      summaryRequests[0]()
      sockets[0].event(staleItem())
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(false)
  })

  it('discards a row response requested before a personal cutoff that shows fenced content', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    const deleted = String(BigInt(row.lastSequence) + 1n)
    lastSummary = {
      id: '01BX5ZZKBKACTAV9WEVGEMMVR1',
      sequence: deleted,
      senderId: recipient.id,
      senderUsername: 'katya',
      createdAt: '2026-11-19T10:00:00Z',
      bodyPreview: 'Deleted for me',
      deleted: false,
    }
    holdSummaryRequests = true
    await act(async () => {
      sockets[0].event({
        type: 'latest',
        version: 1,
        items: [
          { channel: `group:${chatId}:latest`, data: { chatId, sequence: deleted }, skipped: 0 },
        ],
      })
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(summaryRequests).toHaveLength(1)
    lastSummary = null
    holdChatRequests = true
    await act(async () =>
      sockets[0].event({
        type: 'history_changed',
        version: 1,
        eventId: '01BX5ZZKBKACTAV9WEVGEMMVS8',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '8-0',
        chatId,
        sequence: deleted,
        memberSeq: '5',
      }),
    )
    const shown = () => messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview
    await act(async () => {
      summaryRequests.shift()!()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shown()).not.toBe('Deleted for me')
    await act(async () => {
      for (const release of summaryRequests.splice(0)) release()
      await vi.advanceTimersByTimeAsync(3000)
      for (const release of summaryRequests.splice(0)) release()
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(shown()).not.toBe('Deleted for me')
  })

  it('strips a fenced preview from a directory response requested before the cutoff', async () => {
    vi.useFakeTimers()
    holdChatRequests = true
    await renderMessenger()
    await act(async () => sockets[0].open())
    await act(async () =>
      sockets[0].event({
        type: 'history_changed',
        version: 1,
        eventId: '01BX5ZZKBKACTAV9WEVGEMMVS7',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '7-0',
        chatId,
        sequence: '9',
        memberSeq: '2',
      }),
    )
    lastSummary = null
    await act(async () => {
      chatRequests.shift()!(
        Response.json({
          chats: [
            {
              ...group,
              lastSequence: '9',
              lastMessage: {
                id: '01BX5ZZKBKACTAV9WEVGEMMVR2',
                sequence: '9',
                senderId: recipient.id,
                senderUsername: 'katya',
                createdAt: '2026-11-19T10:00:00Z',
                bodyPreview: 'cleared body',
                deleted: false,
              },
            },
          ],
          nextCursor: null,
        }),
      )
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).not.toBe(
      'cleared body',
    )
    lastSummary = {
      id: '01BX5ZZKBKACTAV9WEVGEMMVR3',
      sequence: '8',
      senderId: recipient.id,
      senderUsername: 'katya',
      createdAt: '2026-11-19T09:59:00Z',
      bodyPreview: 'still visible',
      deleted: false,
    }
    await act(async () => {
      for (const release of chatRequests.splice(0))
        release(Response.json({ chats: [], nextCursor: null }))
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview).toBe(
      'still visible',
    )
  })

  const hint = (sequence: string, memberSeq: string) => ({
    type: 'history_changed',
    version: 1,
    eventId: '01BX5ZZKBKACTAV9WEVGEMMVS6',
    room: `user:${userId}`,
    epoch: 'epoch',
    streamId: `${memberSeq}-0`,
    chatId,
    sequence,
    memberSeq,
  })
  const preview = (sequence: string, bodyPreview: string) => ({
    id: `01BX5ZZKBKACTAV9WEVGEMMV${sequence.padStart(2, '0')}`,
    sequence,
    senderId: recipient.id,
    senderUsername: 'katya',
    createdAt: '2026-11-19T10:00:00Z',
    bodyPreview,
    deleted: false,
  })
  const shownPreview = () =>
    messenger.chats.find((chat) => chat.id === chatId)?.lastMessage?.bodyPreview

  it('keeps a fresh preview when a directory page requested before a fence arrives later', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => sockets[0].open())
    holdChatRequests = true
    await act(async () => {
      sockets[0].event({
        type: 'membership_changed',
        version: 1,
        eventId: '01BX5ZZKBKACTAV9WEVGEMMVS5',
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '5-0',
        chatId,
        seq: '3',
      })
      await vi.advanceTimersByTimeAsync(10)
    })
    lastSummary = preview('8', 'still visible')
    await act(async () => {
      sockets[0].event(hint('9', '3'))
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(shownPreview()).toBe('still visible')
    holdSummaryRequests = true
    await act(async () => {
      for (const release of chatRequests.splice(0))
        release(
          Response.json({
            chats: [{ ...group, lastSequence: '9', lastMessage: preview('9', 'cleared body') }],
            nextCursor: null,
          }),
        )
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shownPreview()).toBe('still visible')
  })

  it('does not let a deep-link lookup requested before a fence restore a deleted preview', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    lastSummary = preview('9', 'deleted body')
    holdSummaryRequests = true
    await act(async () => {
      window.history.pushState(null, '', `/groups/${chatId}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(summaryRequests.length).toBeGreaterThanOrEqual(1)
    const lookup = summaryRequests.shift()!
    lastSummary = preview('8', 'still visible')
    holdSummaryRequests = false
    await act(async () => {
      sockets[0].event(hint('9', '4'))
      await vi.advanceTimersByTimeAsync(3000)
    })
    await act(async () => {
      lookup()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shownPreview()).not.toBe('deleted body')
  })

  it('applies only membership details from the group members dialog', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => sockets[0].open())
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    await act(async () =>
      messenger.updateChat({
        ...row,
        name: 'Renamed',
        memberCount: 3,
        lastSequence: '99',
        lastMessage: preview('99', 'deleted body'),
      }),
    )
    const updated = messenger.chats.find((chat) => chat.id === chatId)!
    expect(updated).toMatchObject({
      name: 'Renamed',
      memberCount: 3,
      lastSequence: row.lastSequence,
    })
    expect(updated.lastMessage).toEqual(row.lastMessage)
  })

  it('lets the fence refresh win when a delayed deep-link lookup arrives first', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    lastSummary = preview('9', 'deleted body')
    holdSummaryRequests = true
    await act(async () => {
      window.history.pushState(null, '', `/groups/${chatId}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
      await vi.advanceTimersByTimeAsync(10)
    })
    const lookup = summaryRequests.shift()!
    lastSummary = preview('8', 'still visible')
    await act(async () => {
      sockets[0].event(hint('9', '6'))
      await vi.advanceTimersByTimeAsync(3000)
    })
    await act(async () => {
      lookup()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shownPreview()).not.toBe('deleted body')
    await act(async () => {
      for (const release of summaryRequests.splice(0)) release()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shownPreview()).toBe('still visible')
  })

  it('keeps a newer directory row when an older deep-link lookup arrives', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    lastSummary = preview('7', 'old lookup')
    holdSummaryRequests = true
    await act(async () => {
      window.history.pushState(null, '', `/groups/${chatId}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
      await vi.advanceTimersByTimeAsync(10)
    })
    const lookup = summaryRequests.shift()!
    holdChatRequests = true
    await act(async () => {
      void messenger.refreshChats(true)
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      for (const release of chatRequests.splice(0))
        release(
          Response.json({
            chats: [{ ...group, lastSequence: '8', lastMessage: preview('8', 'fresh directory') }],
            nextCursor: null,
          }),
        )
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shownPreview()).toBe('fresh directory')
    await act(async () => {
      lookup()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shownPreview()).toBe('fresh directory')
  })

  it('installs a deep-link lookup when a newer directory page did not include its row', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    lastSummary = preview('9', 'lookup preview')
    holdSummaryRequests = true
    await act(async () => {
      window.history.pushState(null, '', `/groups/${chatId}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
      await vi.advanceTimersByTimeAsync(10)
    })
    const lookup = summaryRequests.shift()!
    holdChatRequests = true
    await act(async () => {
      void messenger.refreshChats(false)
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      for (const release of chatRequests.splice(0))
        release(Response.json({ chats: [], nextCursor: null }))
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      lookup()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(shownPreview()).toBe('lookup preview')
  })

  it('keeps a members dialog update when an older directory response arrives', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => sockets[0].open())
    holdChatRequests = true
    await act(async () => {
      void messenger.refreshChats(false)
      await vi.advanceTimersByTimeAsync(10)
    })
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    await act(async () =>
      messenger.updateChat({ ...row, memberCount: 3, members: [session.user, recipient] }),
    )
    await act(async () => {
      for (const release of chatRequests.splice(0))
        release(
          Response.json({
            chats: [{ ...group, memberCount: 2, lastSequence: row.lastSequence }],
            nextCursor: null,
          }),
        )
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({ memberCount: 3 })
  })

  it('ignores a members dialog response that started before a newer directory refresh', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => sockets[0].open())
    const row = messenger.chats.find((chat) => chat.id === chatId)!
    const dialogGeneration = messenger.beginChatUpdate()
    groupMemberCount = 3
    await act(async () => {
      await messenger.refreshChats(false)
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)?.memberCount).toBe(3)
    await act(async () => messenger.updateChat({ ...row, memberCount: 2 }, dialogGeneration))
    expect(messenger.chats.find((chat) => chat.id === chatId)?.memberCount).toBe(3)
  })

  it('refreshes the directory when the gateway removes a latest subscription', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => sockets[0].open())
    paths = []
    await act(async () => {
      sockets[0].event({
        type: 'unsubscribed',
        version: 1,
        channel: `group:${chatId}:latest`,
        reason: 'revoked',
      })
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(paths.some((path) => /\/chats(\?|$)/.test(path))).toBe(true)
  })

  it('deletes a never-opened chat without changing selection or loading its history', async () => {
    await renderMessenger()
    const selected = messenger.selectedId
    paths = []
    await act(async () => {
      await messenger.deleteChatById(direct.id, 'SELF')
    })
    expect(deletionCalls).toEqual([
      { chatId: direct.id, requestId: expect.any(String), scope: 'SELF', target: 'CHAT' },
    ])
    expect(messenger.selectedId).toBe(selected)
    expect(paths.some((path) => path.includes(`/chats/${direct.id}/messages`))).toBe(false)
  })

  it('retains an arbitrary-chat deletion request ID after failure and uses a fresh one after success', async () => {
    await renderMessenger()
    failDeletion = true
    await act(async () => {
      await expect(messenger.clearChatHistory(direct.id, 'EVERYONE')).rejects.toThrow('Unavailable')
    })
    failDeletion = false
    await act(async () => {
      await messenger.clearChatHistory(direct.id, 'EVERYONE')
    })
    expect(deletionCalls[0]).toEqual(deletionCalls[1])
    expect(deletionCalls[1]).toMatchObject({
      chatId: direct.id,
      scope: 'EVERYONE',
      target: 'HISTORY',
    })
    await act(async () => {
      await messenger.clearChatHistory(direct.id, 'EVERYONE')
    })
    expect(deletionCalls[2].requestId).not.toBe(deletionCalls[1].requestId)
    expect(paths.some((path) => path.includes(`/chats/${direct.id}/messages`))).toBe(false)
  })

  it('pauses directory and pending-send polling for the whole offline interval', async () => {
    vi.useFakeTimers()
    let online = true
    vi.spyOn(dom.window.navigator, 'onLine', 'get').mockImplementation(() => online)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.sendMessage(chatId, 'Waiting for a result')
    })
    paths = []
    await act(async () => {
      online = false
      window.dispatchEvent(new dom.window.Event('offline'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90000)
    })
    expect(paths).toEqual([])
    expect(messenger.pending).toHaveLength(1)
    expect(messenger.error).toBeNull()
    await act(async () => {
      online = true
      window.dispatchEvent(new dom.window.Event('online'))
      await vi.advanceTimersByTimeAsync(1000)
      sockets[1].open()
    })
    expect(paths.some((path) => path.includes('/sends/status'))).toBe(true)
  })

  it('keeps cached chats without a toast when an in-flight refresh fails offline', async () => {
    let online = true
    vi.spyOn(dom.window.navigator, 'onLine', 'get').mockImplementation(() => online)
    await renderMessenger()
    const chats = messenger.chats
    holdChatRequests = true
    let refresh!: Promise<unknown>
    await act(async () => {
      refresh = messenger.refreshChats()
    })
    await act(async () => {
      online = false
      window.dispatchEvent(new dom.window.Event('offline'))
      chatRequests[0](Response.json({ message: 'Failed to fetch' }, { status: 403 }))
      await refresh
    })
    expect(messenger.chats).toEqual(chats)
    expect(messenger.error).toBeNull()
  })

  it('hides another device history and sidebar, then resurfaces the same chat with its cutoff', async () => {
    historyMessages = ['1', '2'].map((sequence) => ({
      id: sequence.padStart(26, '0'),
      chatId,
      senderId: recipient.id,
      sequence,
      body: `Original ${sequence}`,
      createdAt: '2026-11-04T10:00:00Z',
    }))
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => sockets[0].open())
    expect(messenger.messages[chatId]).toHaveLength(2)
    clearedThrough = '2'
    memberSeq = '1'
    hidden = true
    await act(async () =>
      sockets[0].event({
        type: 'history_changed',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FAZ',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '3-0',
        chatId,
        sequence: '2',
        memberSeq: '1',
      }),
    )
    expect(messenger.selectedId).toBeNull()
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(false)
    expect(messenger.messages[chatId]).toEqual([])
    historyMessages.push({
      id: '00000000000000000000000003',
      chatId,
      senderId: recipient.id,
      sequence: '3',
      body: 'New message',
      createdAt: '2026-11-04T10:01:00Z',
    })
    hidden = false
    await act(async () =>
      sockets[0].event({
        type: 'message_saved',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FB0',
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '4-0',
        chatId,
        requestId: '01ARZ3NDEKTSV4RRFFQ69G5FB1',
        messageId: '00000000000000000000000003',
        sequence: '3',
        senderId: recipient.id,
        body: 'New message',
        createdAt: '2026-11-04T10:01:00Z',
      }),
    )
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(true)
    await act(async () => messenger.selectChat(chatId))
    expect(messenger.messages[chatId].map((message) => message.sequence)).toEqual(['3'])
  })
  it(
    'reads visible rows after a background burst through the actual socket, messenger and panel callers',
    { timeout: 20_000 },
    async () => {
      vi.useFakeTimers()
      renderPanel = true
      let focused = false
      vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
      const positions = new WeakMap<HTMLElement, number>()
      Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get() {
          return this.matches('.chat-body')
            ? this.querySelectorAll('[data-message-id]').length * 40
            : 0
        },
      })
      Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() {
          return this.matches('.chat-body') ? 400 : 0
        },
      })
      Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollTop', {
        configurable: true,
        get() {
          return positions.get(this) ?? 0
        },
        set(value) {
          positions.set(
            this,
            Math.min(Math.max(0, value), Math.max(0, this.scrollHeight - this.clientHeight)),
          )
        },
      })
      vi.spyOn(dom.window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
        function (this: HTMLElement) {
          const scroller = this.closest<HTMLElement>('.chat-body')
          const index = scroller
            ? [...scroller.querySelectorAll('[data-message-id]')].indexOf(this)
            : -1
          const top = this.matches('.chat-body') ? 0 : index * 40 - (scroller?.scrollTop ?? 0)
          const height = this.matches('.chat-body') ? 400 : 40
          return {
            top,
            bottom: top + height,
            height,
            left: 0,
            right: 500,
            width: 500,
            x: 0,
            y: top,
            toJSON: () => ({}),
          } as DOMRect
        },
      )
      window.history.replaceState(null, '', `/groups/${chatId}`)
      await renderMessenger()
      await act(async () => sockets[0].open())
      for (let batch = 0; batch < 10; batch += 1)
        await act(async () => {
          for (let index = 1; index <= 40; index += 1) {
            const sequence = String(batch * 40 + index)
            const row = {
              id: sequence.padStart(26, '0'),
              chatId,
              senderId: recipient.id,
              sequence,
              body: `Message ${sequence}`,
              createdAt: '2026-11-04T10:00:00Z',
            }
            historyMessages.push(row)
            const { id, ...fields } = row
            sockets[0].event({
              type: 'message_saved',
              version: 1,
              eventId: String(Number(sequence) + 1000).padStart(26, '0'),
              room: `group:${chatId}`,
              epoch: 'epoch',
              streamId: `${sequence}-0`,
              requestId: String(Number(sequence) + 2000).padStart(26, '0'),
              messageId: id,
              ...fields,
            })
          }
          await vi.advanceTimersByTimeAsync(50)
        })
      await act(async () => vi.advanceTimersByTimeAsync(2000))
      expect(messenger.messages[chatId].at(-1)?.sequence).toBe('400')
      expect(readCalls).toEqual([])
      focused = true
      await act(async () => {
        window.dispatchEvent(new dom.window.Event('focus'))
        await vi.advanceTimersByTimeAsync(699)
      })
      expect(readCalls).toEqual([])
      await act(async () => vi.advanceTimersByTimeAsync(1001))
      expect(readCalls.at(-1)).toBe('400')
    },
  )
  it('refreshes an open group after a member is added on another device', async () => {
    groupMemberCount = 2
    groupMembers = [session.user, recipient]
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    const charlie = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAY', username: 'charlie' }
    groupMemberCount = 3
    groupMembers = [session.user, recipient, charlie]
    await act(async () => {
      sockets[0].event({
        type: 'membership_changed',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FAZ',
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '3-0',
        chatId,
        seq: '5',
      })
    })
    expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
      memberCount: 3,
      members: [session.user, recipient, charlie],
    })
    expect(messenger.selectedId).toBe(chatId)
    expect(window.location.pathname).toBe(`/groups/${chatId}`)
  })
  it.each([2, 3])(
    'refreshes the remaining members when the resulting count is %s without closing the group',
    async (count) => {
      const charlie = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAY', username: 'charlie' }
      const dave = { id: '01ARZ3NDEKTSV4RRFFQ69G5FB1', username: 'dave' }
      groupMemberCount = 3
      groupMembers = [session.user, recipient, charlie]
      window.history.replaceState(null, '', `/groups/${chatId}`)
      await renderMessenger()
      await act(async () => {
        sockets[0].open()
      })
      expect(messenger.chats.find((chat) => chat.id === chatId)?.members).toContainEqual(recipient)

      holdChatRequests = true
      await act(async () => {
        sockets[0].event({
          type: 'member_removed',
          version: 1,
          eventId: '01ARZ3NDEKTSV4RRFFQ69G5FAZ',
          room: `group:${chatId}`,
          epoch: 'epoch',
          streamId: '2-0',
          chatId,
          memberId: recipient.id,
          seq: '5',
        })
      })

      groupMemberCount = count
      groupMembers = count === 2 ? [session.user, charlie] : [session.user, charlie, dave]
      await act(async () => {
        chatRequests[0](
          Response.json({ chats: [{ ...group, memberCount: count }], nextCursor: null }),
        )
      })

      expect(messenger.selectedId).toBe(chatId)
      expect(messenger.chats.find((chat) => chat.id === chatId)).toMatchObject({
        memberCount: count,
        members: groupMembers,
      })
      expect(window.location.pathname).toBe(`/groups/${chatId}`)
    },
  )
  it('preserves Forward history when restoring a trailing-slash conversation URL', async () => {
    existingDirect = true
    window.history.replaceState(null, '', `/users/${recipient.id}/`)
    window.history.pushState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    expect(messenger.selectedId).toBe(chatId)

    await act(async () => {
      window.history.back()
      await vi.waitFor(() => expect(window.location.pathname).toMatch(/^\/users\//))
    })
    expect(messenger.selectedId).toBe(direct.id)
    expect(window.location.pathname).toBe(`/users/${recipient.id}`)

    await act(async () => {
      window.history.forward()
      await vi.waitFor(() => expect(window.location.pathname).toBe(`/groups/${chatId}`))
    })
    expect(messenger.selectedId).toBe(chatId)
  })
  it('restores the latest visible messages when returning through browser history', async () => {
    existingDirect = true
    historyMessages = ['1', '2', '3'].map((sequence) => ({
      id: sequence.padStart(26, '0'),
      chatId: direct.id,
      senderId: recipient.id,
      sequence,
      body: `Message ${sequence}`,
      createdAt: '2026-11-01T10:00:00Z',
    }))
    window.history.replaceState(null, '', `/users/${recipient.id}`)
    await renderMessenger()
    await act(async () => sockets[0].open())
    expect(messenger.messages[direct.id]?.map((message) => message.body)).toEqual([
      'Message 1',
      'Message 2',
      'Message 3',
    ])
    await act(async () => messenger.selectChat(chatId))
    expect(messenger.messages[direct.id]).toHaveLength(1)

    await act(async () => {
      window.history.replaceState(null, '', `/users/${recipient.id}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
    })

    expect(messenger.messages[direct.id]?.map((message) => message.body)).toEqual([
      'Message 1',
      'Message 2',
      'Message 3',
    ])
  })
  it('restores an unsent direct conversation from its recipient URL without fetching draft history', async () => {
    window.history.replaceState(null, '', `/users/${recipient.id}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    expect(messenger.draftChat?.members).toEqual([session.user, recipient])
    expect(messenger.selectedId).toBe(`draft:${recipient.id}`)
    await act(async () => {
      expect(messenger.sendMessage(`draft:${recipient.id}`, 'First message')).toBe(true)
    })
    expect(paths.some((path) => path.includes('/chats/draft'))).toBe(false)
    expect(window.location.pathname).toBe(`/users/${recipient.id}`)
  })

  it('resolves an existing direct conversation outside the first directory page and handles navigation', async () => {
    existingDirect = true
    window.history.replaceState(null, '', `/users/${recipient.id}`)
    await renderMessenger()
    expect(messenger.selectedId).toBe(direct.id)
    expect(messenger.chats.some((chat) => chat.id === direct.id)).toBe(true)
    await act(async () => messenger.selectChat(chatId))
    expect(window.location.pathname).toBe(`/groups/${chatId}`)
    await act(async () => {
      window.history.replaceState(null, '', `/users/${recipient.id}`)
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
    })
    expect(messenger.selectedId).toBe(direct.id)
    await act(async () => messenger.closeChat())
    expect(window.location.pathname).toBe('/')
    expect(messenger.selectedId).toBeNull()
  })

  it('reports an unknown recipient without silently opening another chat', async () => {
    failDirectLookup = true
    window.history.replaceState(null, '', `/users/${recipient.id}`)
    await renderMessenger()
    expect(messenger.selectedId).toBeNull()
    expect(messenger.error).toBe('User not found')
  })

  it('rejects malformed conversation links before requesting a typed ID', async () => {
    window.history.replaceState(null, '', '/users/invalid')
    await renderMessenger()
    expect(messenger.selectedId).toBeNull()
    expect(messenger.error).toBe('This conversation link is invalid.')
    expect(paths.some((path) => path.includes('invalid'))).toBe(false)
  })
  it('does not request persisted history when focusing an unsent direct chat', async () => {
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      await messenger.createDirect({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAX', username: 'bob' })
    })
    paths = []

    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })

    expect(messenger.selectedId).toBe('draft:01ARZ3NDEKTSV4RRFFQ69G5FAX')
    expect(paths.filter((path) => path.includes('/chats/draft'))).toEqual([])
  })
  it('subscribes to a newly available group on the existing socket without reloading', async () => {
    holdChatRequests = true
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      chatRequests[0](Response.json({ chats: [], nextCursor: null }))
    })
    expect(messenger.chats).toEqual([])

    await act(async () => {
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAX')
    })
    await act(async () => {
      chatRequests[1](Response.json({ chats: [group], nextCursor: null }))
    })
    expect(messenger.selectedId).toBeNull()
    await act(async () => {
      messenger.selectChat(chatId)
    })

    expect(sockets).toHaveLength(1)
    expect(messenger.selectedId).toBe(chatId)
    expect(messenger.chats.map((chat) => chat.id)).toEqual([chatId])
    expect(sockets[0].sent.map((data) => JSON.parse(data))).toContainEqual({
      type: FrameType.SUBSCRIBE_MANY,
      version: 1,
      subscriptions: [{ chatId, kind: ChatKind.GROUP, lastAppliedSequence: '0' }],
    })
  })

  it('shares an active session check without caching authorization for later focus events', async () => {
    await act(async () => {
      root.render(<App />)
    })
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    expect(sessionRequests).toHaveLength(1)

    await act(async () => {
      sessionRequests[0](Response.json({ userId, username: 'alice', deviceId: 'device' }))
    })
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    expect(sessionRequests).toHaveLength(2)
  })

  it('keeps the current chat offline, skips focus requests, and validates the session on reconnect', async () => {
    let online = true
    vi.spyOn(dom.window.navigator, 'onLine', 'get').mockImplementation(() => online)
    await act(async () => {
      root.render(<App />)
    })
    await act(async () => {
      sessionRequests[0](Response.json({ userId, username: 'alice', deviceId: 'device' }))
      sockets[0]?.open()
    })
    const workspace = container.querySelector('.workspace')
    expect(workspace).not.toBeNull()
    paths = []
    await act(async () => {
      online = false
      window.dispatchEvent(new dom.window.Event('offline'))
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    expect(container.querySelector('.workspace')).toBe(workspace)
    expect(container.textContent).toContain('Waiting for network')
    expect(container.querySelector('.toast')).toBeNull()
    expect(paths).toEqual([])
    expect(sessionRequests).toHaveLength(1)
    await act(async () => {
      online = true
      window.dispatchEvent(new dom.window.Event('online'))
    })
    expect(sessionRequests).toHaveLength(2)
    await act(async () => {
      sessionRequests[1](Response.json({ message: 'Unauthorized' }, { status: 401 }))
    })
    expect(container.querySelector('h1')?.textContent).toBe('Welcome back')
  })

  it('waits offline on startup and restores automatically without showing the sign-in form', async () => {
    let online = false
    vi.spyOn(dom.window.navigator, 'onLine', 'get').mockImplementation(() => online)
    await act(async () => {
      root.render(<App />)
    })
    expect(sessionRequests).toHaveLength(0)
    expect(container.textContent).toContain("You're offline")
    expect(container.querySelector('form')).toBeNull()
    await act(async () => {
      online = true
      window.dispatchEvent(new dom.window.Event('online'))
    })
    expect(sessionRequests).toHaveLength(1)
    await act(async () => {
      sessionRequests[0](Response.json({ userId, username: 'alice', deviceId: 'device' }))
    })
    expect(container.querySelector('.workspace')).not.toBeNull()
  })

  it('rechecks after reconnect without waiting for an old session request or accepting its late response', async () => {
    let online = true
    vi.spyOn(dom.window.navigator, 'onLine', 'get').mockImplementation(() => online)
    await act(async () => {
      root.render(<App />)
    })
    await act(async () => {
      sessionRequests[0](Response.json({ userId, username: 'alice', deviceId: 'device' }))
    })
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    expect(sessionRequests).toHaveLength(2)
    await act(async () => {
      online = false
      window.dispatchEvent(new dom.window.Event('offline'))
    })
    await act(async () => {
      online = true
      window.dispatchEvent(new dom.window.Event('online'))
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json({ userId, username: 'alice', deviceId: 'device' }))
      sessionRequests[1](Response.json({ message: 'Old authorization' }, { status: 401 }))
    })
    expect(container.querySelector('.workspace')).not.toBeNull()
    expect(container.querySelector('.toast')).toBeNull()
  })

  it('checks fresh session state after logout races an older focus response', async () => {
    await act(async () => {
      root.render(<App />)
    })
    await act(async () => {
      sessionRequests[0](Response.json({ userId, username: 'alice', deviceId: 'device' }))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Main menu"]')!.click()
    })
    await act(async () => {
      ;[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find((item) => item.textContent === 'Sign out')!
        .click()
    })
    expect(logoutRequests).toHaveLength(1)
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    expect(sessionRequests).toHaveLength(2)

    await act(async () => {
      logoutRequests[0](new Response(null, { status: 204 }))
    })
    expect(sessionRequests).toHaveLength(3)
    await act(async () => {
      sessionRequests[2](Response.json({ message: 'Unauthorized' }, { status: 401 }))
    })
    expect(container.querySelector('h1')?.textContent).toBe('Welcome back')

    await act(async () => {
      sessionRequests[1](Response.json({ userId, username: 'alice', deviceId: 'device' }))
    })
    expect(container.querySelector('h1')?.textContent).toBe('Welcome back')
  })

  it('shares an in-flight chat refresh and follows an event burst with one fresh read', async () => {
    holdChatRequests = true
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAX')
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAY')
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAZ')
    })
    expect(chatRequests).toHaveLength(1)
    const shared = messenger.refreshChats()
    expect(messenger.refreshChats()).toBe(shared)

    await act(async () => {
      chatRequests[0](Response.json({ chats: [group], nextCursor: null }))
    })
    expect(chatRequests).toHaveLength(2)
    await act(async () => {
      chatRequests[1](Response.json({ chats: [group], nextCursor: null }))
    })
    expect(chatRequests).toHaveLength(2)
    expect(container.textContent).toBe('Group')
  })

  it('renews the selected group once after coalesced chat-created events', async () => {
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    holdChatRequests = true
    await act(async () => {
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAX')
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAY')
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAZ')
    })
    await act(async () => {
      chatRequests[0](Response.json({ chats: [group], nextCursor: null }))
    })
    await act(async () => {
      chatRequests[1](Response.json({ chats: [group], nextCursor: null }))
    })

    expect(
      sockets[0].sent.filter((data) => JSON.parse(data).type === 'subscribe_many'),
    ).toHaveLength(2)
  })

  it('does not renew a replacement socket when an older socket refresh completes', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    holdChatRequests = true
    await act(async () => {
      chatCreated(sockets[0], '01ARZ3NDEKTSV4RRFFQ69G5FAX')
    })
    await act(async () => {
      sockets[0].close()
      await vi.advanceTimersByTimeAsync(2000)
      sockets[1].open()
      await vi.advanceTimersByTimeAsync(1000)
    })
    await act(async () => {
      chatRequests[0](Response.json({ chats: [group], nextCursor: null }))
    })

    expect(
      sockets[1].sent.filter((data) => JSON.parse(data).type === 'subscribe_many'),
    ).toHaveLength(1)
  })

  it('renews the selected group after an unnamed dependency failure or a failed subscription, not after a failed watch', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      await vi.advanceTimersByTimeAsync(1000)
    })
    const renewals = () =>
      sockets[0].sent.filter((data) => JSON.parse(data).type === 'subscribe_many').length
    const before = renewals()
    await act(async () => {
      for (const command of ['watch_presence', 'watch_online_count'])
        sockets[0].event({ type: 'error', version: 1, code: 'DEPENDENCY_UNAVAILABLE', command })
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(renewals()).toBe(before)
    await act(async () => {
      sockets[0].event({ type: 'error', version: 1, code: 'DEPENDENCY_UNAVAILABLE' })
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(renewals()).toBe(before + 1)
    await act(async () => {
      sockets[0].event({ type: 'error', version: 1, code: 'RATE_LIMITED', command: 'unsubscribe' })
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(renewals()).toBe(before + 1)
    for (const command of ['subscribe', 'subscribe_many']) {
      await act(async () => {
        sockets[0].event({ type: 'error', version: 1, code: 'RATE_LIMITED', command })
        await vi.advanceTimersByTimeAsync(60_000)
      })
    }
    expect(renewals()).toBe(before + 3)
  })

  it('keeps a presence retry from the replaced socket off its successor before the store reconnects', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      await vi.advanceTimersByTimeAsync(1000)
    })
    const watches = (socket: TestSocket) =>
      socket.sent.map((data) => JSON.parse(data)).filter((frame) => frame.type === 'watch_presence')
    await act(async () => {
      sockets[0].event({
        type: 'error',
        version: 1,
        code: 'RATE_LIMITED',
        command: 'watch_presence',
      })
    })
    let beforeReset: unknown[] = []
    await act(async () => {
      sockets[0].close()
      await vi.advanceTimersByTimeAsync(1000)
      sockets[1].open()
      await vi.advanceTimersByTimeAsync(4000)
      beforeReset = watches(sockets[1])
    })
    expect(beforeReset).toEqual([])
    expect(watches(sockets[1])).toEqual([
      { type: 'watch_presence', version: 1, reset: true, add: [] },
    ])
  })

  it('checks chat state on a sequence gap and once a minute instead of polling each feature', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    const head = BigInt(snapshotFor(chatId).snapshotSequence)
    const pinsChanged = (seq: bigint, eventId: string) =>
      sockets[0].event({
        type: 'pins_changed',
        version: 1,
        eventId,
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '5-0',
        chatId,
        seq: String(seq),
      })
    paths = []

    await act(async () => pinsChanged(head + 1n, '01ARZ3NDEKTSV4RRFFQ69G5FB0'))
    expect(paths.filter((path) => path.split('?')[0].endsWith('/state'))).toHaveLength(0)

    await act(async () => pinsChanged(head + 3n, '01ARZ3NDEKTSV4RRFFQ69G5FB1'))
    expect(paths.filter((path) => path.split('?')[0].endsWith('/state'))).toHaveLength(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })

    paths = []
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    const routes = paths.map((path) => path.split('?')[0])
    for (const route of ['/reads', '/visibility', '/changes', '/pins'])
      expect(routes.filter((path) => path.endsWith(route))).toHaveLength(0)
    expect(routes.filter((path) => path.endsWith('/state'))).toHaveLength(2)
  })

  it('retries a failed pin load after the next state check and then stays quiet', async () => {
    vi.useFakeTimers()
    pinFailures = 1
    window.history.replaceState(null, '', `/groups/${chatId}`)
    paths = []
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    const pinLoads = () => paths.filter((path) => path.split('?')[0].endsWith('/pins')).length
    expect(pinLoads()).toBe(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000)
    })
    expect(pinLoads()).toBe(2)
    pinFailures = 0
  })

  it('checks state after an own read without re-checking history visibility', async () => {
    vi.useFakeTimers()
    historyMessages = Array.from({ length: 3 }, (_, index) => ({
      id: String(index + 1).padStart(26, '0'),
      chatId,
      senderId: recipient.id,
      sequence: String(index + 1),
      body: `Message ${index + 1}`,
      createdAt: '2026-11-04T10:00:00Z',
    }))
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    paths = []
    await act(async () => {
      sockets[0].event({
        type: 'reads_changed',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FB2',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '6-0',
        chatId,
        memberSeq: '1',
      })
      await vi.advanceTimersByTimeAsync(1000)
    })
    const routes = paths.map((path) => path.split('?')[0])
    expect(routes.filter((path) => path.endsWith('/state'))).toHaveLength(1)
    for (const route of ['/messages/resolve', '/messages', '/pins'])
      expect(routes.filter((path) => path.endsWith(route))).toHaveLength(0)
    stateMemberSeq = undefined
  })

  it('keeps a read hint that arrived during a primary check owed until a later primary check', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    const readHint = (eventId: string, streamId: string) =>
      sockets[0].event({
        type: 'reads_changed',
        version: 1,
        eventId,
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId,
        chatId,
      })
    stateRequests = []
    holdState = true
    await act(async () => {
      readHint('01ARZ3NDEKTSV4RRFFQ69G5FB3', '7-0')
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      readHint('01ARZ3NDEKTSV4RRFFQ69G5FB4', '8-0')
      await vi.advanceTimersByTimeAsync(10)
    })
    holdState = false
    await act(async () => {
      stateRequests[0].release?.()
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(stateRequests.map((request) => request.primary)).toEqual([true, true])
  })

  it('leaves a chat-list row alone when someone else reads', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    paths = []
    await act(async () => {
      sockets[0].event({
        type: 'reads_changed',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FB5',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '9-0',
        chatId,
      })
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(paths.filter((path) => path.endsWith(`/chats/${chatId}`))).toHaveLength(0)
  })

  it('still runs the queued primary check when the running one fails', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    const readHint = (eventId: string, streamId: string) =>
      sockets[0].event({
        type: 'reads_changed',
        version: 1,
        eventId,
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId,
        chatId,
      })
    stateRequests = []
    holdState = true
    await act(async () => {
      readHint('01ARZ3NDEKTSV4RRFFQ69G5FB6', '10-0')
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      readHint('01ARZ3NDEKTSV4RRFFQ69G5FB7', '11-0')
      await vi.advanceTimersByTimeAsync(10)
    })
    holdState = false
    await act(async () => {
      stateRequests[0].fail = true
      stateRequests[0].release?.()
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(stateRequests.length).toBeGreaterThan(1)
    expect(stateRequests.every((request) => request.primary)).toBe(true)
  })

  it('coalesces repeated focus work while the selected group is current', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    paths = []

    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })

    expect(paths.filter((path) => path.endsWith('/chats'))).toHaveLength(1)
    expect(paths.filter((path) => path.endsWith('/messages'))).toHaveLength(1)
  })

  it('retries focus reads after a failed refresh instead of treating stale data as fresh', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    paths = []
    failChatRequest = true

    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })

    expect(paths.filter((path) => path.endsWith('/chats'))).toHaveLength(2)
  })

  it('retries failed history on focus even while chat metadata is current', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    paths = []
    failHistoryRequest = true

    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })

    expect(paths.filter((path) => path.endsWith('/messages'))).toHaveLength(2)
  })

  it('holds the fan-out of an automatic reconnect until its settle delay passes', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      sockets[0].close()
      await vi.advanceTimersByTimeAsync(1000)
    })
    paths = []
    await act(async () => {
      sockets[1].open()
      await vi.advanceTimersByTimeAsync(499)
    })
    expect(sockets[1].sent).toEqual([])
    expect(paths.filter((path) => path.endsWith('/messages'))).toEqual([])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(sockets[1].sent).not.toEqual([])
    expect(paths.filter((path) => path.endsWith('/messages'))).toHaveLength(1)
  })

  it('announces an automatic reconnect at once while a send is pending', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.sendMessage(chatId, 'Waiting for a result')
    })
    await act(async () => {
      sockets[0].close()
      await vi.advanceTimersByTimeAsync(1000)
    })
    paths = []
    await act(async () => {
      sockets[1].open()
    })
    expect(paths.some((path) => path.includes('/sends/status'))).toBe(true)
  })

  it('runs required history recovery after reconnect despite fresh focus data', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    paths = []

    await act(async () => {
      sockets[0].close()
      await vi.advanceTimersByTimeAsync(2000)
      sockets[1].open()
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(paths.filter((path) => path.endsWith('/messages'))).toHaveLength(1)
    paths = []
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('focus'))
    })
    expect(paths.filter((path) => path.endsWith('/messages'))).toHaveLength(1)
  })

  it('flushes applied progress when the page is hidden', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
    })
    sockets[0].sent = []
    await act(async () => {
      sockets[0].event({
        type: 'message_saved',
        version: 1,
        eventId: '01ARZ3NDEKTSV4RRFFQ69G5FAX',
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '1-0',
        chatId,
        requestId: '01ARZ3NDEKTSV4RRFFQ69G5FAY',
        messageId: '01ARZ3NDEKTSV4RRFFQ69G5FAZ',
        sequence: '1',
        senderId: userId,
        body: 'hello',
        createdAt: '2026-01-01T00:00:00Z',
      })
    })
    expect(sockets[0].sent).toEqual([])
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('pagehide'))
    })
    expect(sockets[0].sent.map((data) => JSON.parse(data))).toEqual([
      { type: 'applied', version: 1, chatId, sequence: '1', epoch: 'epoch', streamId: '1-0' },
    ])
    expect(localStorage.getItem(`relay.${userId}.device.resolved-cursor.v2`)).toBe(
      JSON.stringify({ [chatId]: '1' }),
    )
  })

  it('saves memory-only sends when the page is hidden before React unmounts', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    const prefix = `relay.${userId}.device.pending.`
    const storage = dom.window.Storage.prototype
    const setItem = storage.setItem
    let full = true
    const write = vi.spyOn(storage, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (full && key.startsWith(prefix)) throw new DOMException('full', 'QuotaExceededError')
      setItem.call(this, key, value)
    })
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
        messenger.sendMessage(chatId, 'recover on close')
      })
      const [send] = messenger.pending
      expect(messenger.pendingPersistence).toBe('memory')
      full = false
      await act(async () => {
        window.dispatchEvent(new dom.window.Event('pagehide'))
      })
      const key = Object.keys(localStorage).find((stored) => stored.startsWith(prefix))!
      expect(JSON.parse(localStorage.getItem(key)!).sends).toEqual([send])
    } finally {
      write.mockRestore()
    }
  })
})

describe('ambiguous member removal', () => {
  const removal = (room: string, eventId: string) => ({
    type: 'member_removed',
    version: 1,
    eventId,
    room,
    epoch: 'epoch',
    streamId: '9-0',
    chatId,
    memberId: userId,
    ...(room.startsWith('user:') ? { userSeq: String(++userSeq) } : { seq: '9' }),
  })
  const removeEverywhere = () => {
    sockets[0].event(removal(`user:${userId}`, '01BX5ZZKBKACTAV9WEVGEMMVT1'))
    sockets[0].event(removal(`group:${chatId}`, '01BX5ZZKBKACTAV9WEVGEMMVT2'))
  }
  const frames = (type: string) =>
    sockets[0].sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === type)

  it('holds sends while a delayed removal is checked, then resumes them and recovers the stream and latest subscriptions', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      await vi.advanceTimersByTimeAsync(5000)
    })
    const subscriptions = () => frames('subscribe').length + frames('subscribe_many').length
    const initialSubscriptions = subscriptions()
    const watches = () =>
      sockets[0].sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.mode === 'latest')
        .length
    const initialWatches = watches()
    holdChatRequests = true
    lookupCalls = 0
    await act(async () => {
      removeEverywhere()
      messenger.sendMessage(chatId, 'Still a member')
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(frames('send')).toEqual([])
    expect(messenger.pending.map((send) => send.status)).toEqual(['sending'])
    expect(messenger.selectedId).toBe(chatId)
    await act(async () => {
      chatRequests.shift()!(
        Response.json({
          chats: [{ ...group, members: groupMembers, lastSequence: '0' }],
          nextCursor: null,
        }),
      )
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(lookupCalls).toBe(1)
    expect(frames('send').map((frame) => frame.body)).toEqual(['Still a member'])
    expect(subscriptions()).toBeGreaterThan(initialSubscriptions)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(watches()).toBeGreaterThan(initialWatches)
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(true)
  })

  it('checks removals and sends once under StrictMode effects', async () => {
    vi.useFakeTimers()
    await act(async () => {
      root.render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      )
    })
    await act(async () => {
      sockets.at(-1)!.open()
      messenger.closeChat()
    })
    const socket = sockets.at(-1)!
    memberRemoved = true
    lookupCalls = 0
    await act(async () => {
      socket.event(removal(`user:${userId}`, '01BX5ZZKBKACTAV9WEVGEMMVT4'))
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(lookupCalls).toBe(1)
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(false)
    await act(async () => {
      messenger.sendMessage(`draft:${recipient.id}`, 'Once')
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(
      socket.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'send'),
    ).toHaveLength(1)
  })

  it('discards the chat and its unsent intents after one primary check confirms the removal', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    memberRemoved = true
    lookupCalls = 0
    await act(async () => {
      removeEverywhere()
      messenger.sendMessage(chatId, 'Too late')
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(lookupCalls).toBe(1)
    expect(frames('send')).toEqual([])
    expect(messenger.pending).toEqual([])
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(false)
  })

  it('ignores a negative check that a newer join overtook', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    hidden = true
    memberRemoved = true
    holdLookups = true
    await act(async () => {
      removeEverywhere()
      messenger.sendMessage(chatId, 'Rejoined')
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(lookupRequests).toHaveLength(1)
    memberRemoved = false
    hidden = false
    holdLookups = false
    await act(async () => {
      chatCreated(sockets[0], '01BX5ZZKBKACTAV9WEVGEMMVT3')
      await vi.advanceTimersByTimeAsync(10)
      lookupRequests.shift()!()
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(true)
    expect(frames('send').map((frame) => frame.body)).toEqual(['Rejoined'])
  })

  it('keeps the selected chat when its directory lookup returns a 404 that a newer join overtook', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/groups/${chatId}`)
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      await vi.advanceTimersByTimeAsync(100)
    })
    holdChatRequests = true
    holdLookups = true
    memberRemoved = true
    await act(async () => {
      messenger.refreshChats(false, true)
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => {
      chatRequests.shift()!(Response.json({ chats: [], nextCursor: null }))
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(lookupRequests).toHaveLength(1)
    memberRemoved = false
    holdLookups = false
    holdChatRequests = false
    await act(async () => {
      chatCreated(sockets[0], '01BX5ZZKBKACTAV9WEVGEMMVT5')
      lookupRequests.shift()!()
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(messenger.selectedId).toBe(chatId)
    expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(true)
  })

  it.each(['same room', 'unknown position', 'another room'] as const)(
    'keeps sends paused when a newer removal overtakes a positive lookup from %s',
    async (initial) => {
      vi.useFakeTimers()
      await renderMessenger()
      await act(async () => {
        sockets[0].open()
        messenger.closeChat()
        await vi.advanceTimersByTimeAsync(100)
      })
      holdChatRequests = true
      holdLookups = true
      await act(async () => {
        sockets[0].event(
          initial === 'unknown position'
            ? {
                type: 'unsubscribed',
                version: 1,
                channel: `group:${chatId}:latest`,
                reason: 'revoked',
              }
            : removal(
                initial === 'same room' ? `user:${userId}` : `group:${chatId}`,
                '01BX5ZZKBKACTAV9WEVGEMMVT6',
              ),
        )
        messenger.sendMessage(chatId, 'Keep paused')
        await vi.advanceTimersByTimeAsync(10)
        chatRequests.shift()!(Response.json({ chats: [], nextCursor: null }))
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(lookupRequests).toHaveLength(1)
      const calls = lookupCalls
      memberRemoved = true
      await act(async () => {
        sockets[0].event(removal(`user:${userId}`, '01BX5ZZKBKACTAV9WEVGEMMVT7'))
        lookupRequests.shift()!()
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(lookupCalls).toBe(calls + 1)
      expect(lookupRequests).toHaveLength(1)
      expect(frames('send')).toEqual([])
      expect(messenger.pending.map((send) => send.body)).toEqual(['Keep paused'])
      await act(async () => {
        lookupRequests.shift()!()
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(frames('send')).toEqual([])
      expect(messenger.pending).toEqual([])
      expect(messenger.chats.some((chat) => chat.id === chatId)).toBe(false)
    },
  )

  it('keeps unsent intents through a bounded run of failed checks and retries after reconnecting', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    hidden = true
    lookupFailures = 1000
    lookupCalls = 0
    await act(async () => {
      removeEverywhere()
      messenger.sendMessage(chatId, 'Wait for the service')
      await vi.advanceTimersByTimeAsync(120000)
    })
    const bounded = lookupCalls
    expect(bounded).toBe(12)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120000)
    })
    expect(lookupCalls).toBe(bounded)
    expect(messenger.pending.map((send) => send.body)).toEqual(['Wait for the service'])
    expect(frames('send')).toEqual([])
    lookupFailures = 0
    await act(async () => {
      sockets[0].close()
      await vi.advanceTimersByTimeAsync(40000)
    })
    const reconnected = sockets.at(-1)!
    await act(async () => {
      reconnected.open()
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(
      reconnected.sent
        .map((raw) => JSON.parse(raw))
        .filter((frame) => frame.type === 'send')
        .map((frame) => frame.body),
    ).toEqual(['Wait for the service'])
  })
})

describe('directory repairs overtaken by live previews', () => {
  const live = (sequence: string, messageId: string) => ({
    type: 'latest',
    version: 1,
    items: [
      {
        channel: `group:${chatId}:latest`,
        data: {
          chatId,
          sequence,
          messageId,
          senderId: recipient.id,
          senderUsername: 'katya',
          createdAt: '2026-11-19T10:00:00Z',
          preview: `Live ${sequence}`,
        },
        skipped: 0,
      },
    ],
  })
  const row = () => messenger.chats.find((chat) => chat.id === chatId)!

  it('applies a private-state repair that a live preview overtook and keeps its repair reason', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    await act(async () => sockets[0].event(live('1', '01BX5ZZKBKACTAV9WEVGEMMVQ1')))
    holdSummaryRequests = true
    markedUnread = true
    summarySequence = '1'
    await act(async () => {
      sockets[0].event({
        type: 'chat_preferences_changed',
        version: 1,
        eventId: '01BX5ZZKBKACTAV9WEVGEMMVQ9',
        room: `user:${userId}`,
        epoch: 'epoch',
        streamId: '4-0',
        chatId,
        memberSeq: '3',
      })
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(summaryRequests).toHaveLength(1)
    await act(async () => sockets[0].event(live('2', '01BX5ZZKBKACTAV9WEVGEMMVQ2')))
    holdSummaryRequests = false
    await act(async () => {
      summaryRequests.shift()!()
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(row()).toMatchObject({ markedUnread: true, lastSequence: '2' })
    expect(row().lastMessage?.bodyPreview).toBe('Live 2')
    summarySequence = '2'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(summaryBatches).toHaveLength(2)
    expect(row()).toMatchObject({ markedUnread: true, lastSequence: '2' })
  })

  it('applies a fresh roster from a directory response that a live preview overtook', async () => {
    vi.useFakeTimers()
    await renderMessenger()
    await act(async () => {
      sockets[0].open()
      messenger.closeChat()
    })
    holdChatRequests = true
    await act(async () => {
      sockets[0].event({
        type: 'membership_changed',
        version: 1,
        eventId: '01BX5ZZKBKACTAV9WEVGEMMVQ8',
        room: `group:${chatId}`,
        epoch: 'epoch',
        streamId: '4-0',
        chatId,
        seq: '1',
      })
      await vi.advanceTimersByTimeAsync(10)
    })
    await act(async () => sockets[0].event(live('1', '01BX5ZZKBKACTAV9WEVGEMMVQ1')))
    await act(async () => {
      for (const release of chatRequests.splice(0))
        release(
          Response.json({
            chats: [{ ...group, name: 'Renamed', memberCount: 7, lastSequence: '0' }],
            nextCursor: null,
          }),
        )
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(row()).toMatchObject({ name: 'Renamed', memberCount: 7, lastSequence: '1' })
    expect(row().lastMessage?.bodyPreview).toBe('Live 1')
  })
})
