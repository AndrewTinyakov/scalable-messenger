import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Chat, ChatSummary } from '../entities/chat/model'
import { ApiError, type api } from '../shared/api/http'
import { useChatDirectory } from './useChatDirectory'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}
const older: Chat = {
  id: 'chat',
  kind: 'DIRECT',
  name: null,
  members: [],
  memberCount: 2,
  lastSequence: '2',
  unreadCount: 2,
  unreadCountCapped: false,
  activityAt: '2026-01-01T00:00:00Z',
  lastMessage: {
    id: 'old',
    sequence: '2',
    senderId: 'peer',
    senderUsername: 'peer',
    createdAt: '2026-01-01T00:00:00Z',
    bodyPreview: 'old',
    deleted: false,
  },
}
const newer: Chat = {
  ...older,
  lastSequence: '3',
  unreadCount: 0,
  activityAt: '2026-02-01T00:00:00Z',
  lastMessage: { ...older.lastMessage!, id: 'new', sequence: '3', bodyPreview: 'new' },
}
let root: Root
let dom: JSDOM
let directory: ReturnType<typeof useChatDirectory>
const chats = vi.fn()
const chat = vi.fn()
const chatSummaries = vi.fn()
const options = {
  sessionApi: { chats, chat, chatSummaries } as unknown as ReturnType<typeof api.forSession>,
  userId: '01ARZ3NDEKTSV4RRFFQ69G5FZZ',
  selectedId: null,
  selectedIdRef: { current: null as string | null },
  recordLatest: vi.fn(),
  onRefreshed: vi.fn(),
  setError: vi.fn(),
}
function Harness() {
  directory = useChatDirectory(options)
  return null
}
beforeEach(async () => {
  dom = new JSDOM('<div id="root"></div>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  options.selectedIdRef.current = null
  chats.mockReset().mockResolvedValue({ chats: [older], nextCursor: null })
  chat.mockReset()
  chatSummaries
    .mockReset()
    .mockImplementation((ids: string[]) => Promise.all(ids.map((id) => chat(id))))
  root = createRoot(document.getElementById('root')!)
  await act(async () => {
    root.render(<Harness />)
  })
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})
it('retains current preferences and a cleared preview after a selected-chat lookup fails', async () => {
  const lookup = deferred<Chat>()
  options.selectedIdRef.current = older.id
  chats.mockResolvedValueOnce({ chats: [], nextCursor: null })
  chat.mockReturnValueOnce(lookup.promise).mockResolvedValue(older)
  let refresh!: Promise<Chat[]>
  await act(async () => {
    refresh = directory.refreshChats(true)
  })
  await act(async () => {
    directory.confirmMembership(older.id)
    directory.fencePreviews(older.id, { cleared: '2' })
    directory.applyPreferences(older.id, { mutedForever: true })
  })
  await act(async () => {
    lookup.reject(new ApiError(404, 'Chat not found'))
    await refresh
  })
  expect(directory.chats[0]).toMatchObject({ id: older.id, lastMessage: null, mutedForever: true })
})

it('retries a direct repair when a live preview overtakes it but misses a newer message', async () => {
  const first = deferred<Chat>()
  const latest: Chat = {
    ...newer,
    lastSequence: '4',
    lastMessage: { ...newer.lastMessage!, id: 'newest', sequence: '4', bodyPreview: 'repaired' },
  }
  chat.mockReturnValueOnce(first.promise).mockResolvedValueOnce(latest)
  let repair!: Promise<void>
  await act(async () => {
    repair = directory.refreshChatSummary(older.id)
    directory.applyActivity(older.id, '3', {
      messageId: 'live',
      senderId: 'peer',
      senderUsername: 'peer',
      createdAt: '2026-01-02T00:00:00Z',
      preview: 'live',
    })
  })
  await act(async () => {
    first.resolve(latest)
    await repair
  })
  expect(chat).toHaveBeenCalledTimes(2)
  expect(directory.chats[0].lastMessage?.bodyPreview).toBe('repaired')
})

it('repairs a failed read across a new message without leaving an exact optimistic count', async () => {
  const first = deferred<Chat>()
  const second = deferred<Chat>()
  chat.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  await act(async () => {
    directory.markRead(older.id, '2')
    directory.settleRead(older.id)
    directory.applyActivity(older.id, '3', {
      messageId: 'live',
      senderId: 'peer',
      senderUsername: 'peer',
      createdAt: '2026-01-02T00:00:00Z',
      preview: 'live',
    })
  })
  await act(async () => first.resolve(older))
  expect(directory.chats[0]).toMatchObject({ unreadCount: 3, unreadEstimated: true })
  await act(async () => second.resolve({ ...newer, unreadCount: 3 }))
  expect(directory.chats[0]).toMatchObject({ unreadCount: 3, unreadEstimated: undefined })
})

it('installs a direct unread repair even when another chat is removed', async () => {
  const response = deferred<Chat>()
  const unrelated = { ...older, id: 'unrelated' }
  chats.mockResolvedValueOnce({ chats: [older, unrelated], nextCursor: null })
  await act(async () => directory.refreshChats())
  chat.mockReturnValueOnce(response.promise)
  await act(async () => {
    directory.markRead(older.id, '2')
    directory.settleRead(older.id)
    directory.removeChat(unrelated.id)
    chats.mockResolvedValueOnce({ chats: [], nextCursor: null })
    await directory.refreshChats()
    response.resolve(older)
  })
  expect(directory.chats).toHaveLength(1)
  expect(directory.chats[0]).toMatchObject({ unreadCount: 2, unreadEstimated: undefined })
})

it('repairs one row through the summaries endpoint without loading chat details', async () => {
  chatSummaries.mockReset().mockResolvedValueOnce([{ ...newer }])
  await act(async () => {
    await directory.refreshChatSummary('chat')
  })
  expect(chatSummaries).toHaveBeenCalledWith(['chat'])
  expect(chat).not.toHaveBeenCalled()
  expect(directory.chats[0]?.lastSequence).toBe(newer.lastSequence)
})
it('discards a superseded summary completed after the newer summary', async () => {
  const first = deferred<Chat>()
  const second = deferred<Chat>()
  chat.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  let pending!: Promise<void>
  await act(async () => {
    pending = directory.refreshChatSummary('chat')
    const latest = directory.refreshChatSummary('chat')
    second.resolve(newer)
    await latest
  })
  await act(async () => {
    first.resolve(older)
    await pending
  })
  expect(directory.chats[0]).toEqual(newer)
})
it.each(['directory', 'summary'] as const)(
  'keeps the newer response when %s starts first and completes last',
  async (first) => {
    const page = deferred<{ chats: Chat[]; nextCursor: null }>()
    const summary = deferred<Chat>()
    chats.mockReturnValueOnce(page.promise)
    chat.mockReturnValueOnce(summary.promise)
    let firstRequest!: Promise<unknown>
    await act(async () => {
      firstRequest =
        first === 'directory' ? directory.refreshChats() : directory.refreshChatSummary('chat')
      const latest =
        first === 'directory' ? directory.refreshChatSummary('chat') : directory.refreshChats()
      if (first === 'directory') summary.resolve(newer)
      else page.resolve({ chats: [newer], nextCursor: null })
      await latest
    })
    await act(async () => {
      if (first === 'directory') page.resolve({ chats: [older], nextCursor: null })
      else summary.resolve(older)
      await firstRequest
    })
    expect(directory.chats[0]).toEqual(newer)
  },
)
it.each([
  ['directory', 'before'],
  ['directory', 'after'],
  ['summary', 'before'],
  ['summary', 'after'],
] as const)(
  'applies the successful %s when the later request fails %s it completes',
  async (first, failureTiming) => {
    const other = { ...older, id: 'other', activityAt: '2026-01-15T00:00:00Z' }
    await act(async () => directory.rememberChat(other))
    const page = deferred<{ chats: Chat[]; nextCursor: null }>()
    const summary = deferred<Chat>()
    chats.mockReturnValueOnce(page.promise)
    chat.mockReturnValueOnce(summary.promise)
    const failure = new Error('Connection lost')
    let successful!: Promise<unknown>
    let failed!: Promise<unknown>
    await act(async () => {
      successful =
        first === 'directory' ? directory.refreshChats() : directory.refreshChatSummary('chat')
      failed =
        first === 'directory'
          ? directory.refreshChatSummary('chat').catch((cause: unknown) => cause)
          : directory.refreshChats()
    })
    const fail = async () => {
      if (first === 'directory') summary.reject(failure)
      else page.reject(failure)
      await failed
    }
    if (failureTiming === 'before') await act(fail)
    await act(async () => {
      if (first === 'directory') page.resolve({ chats: [newer, other], nextCursor: null })
      else summary.resolve(newer)
      await successful
    })
    if (failureTiming === 'after') await act(fail)
    expect(directory.chats).toEqual([newer, other])
  },
)
it('does not restore an unread badge after a read on another device at the same sequence', async () => {
  const first = deferred<Chat>()
  chat.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ...older, unreadCount: 0 })
  let pending!: Promise<void>
  await act(async () => {
    pending = directory.refreshChatSummary('chat')
    await directory.refreshChatSummary('chat')
  })
  await act(async () => {
    first.resolve(older)
    await pending
  })
  expect(directory.chats[0].unreadCount).toBe(0)
})

it('includes a chat activated ahead of the cursor exactly once when pagination completes', async () => {
  const rows: Chat[] = Array.from({ length: 130 }, (_, index) => ({
    ...older,
    id: `chat-${index}`,
    activityAt: new Date(Date.UTC(2026, 0, 1, 0, 130 - index)).toISOString(),
  }))
  chats.mockImplementation(async (cursor?: string) => {
    const start = cursor ? rows.findIndex((row) => row.id === cursor) + 1 : 0
    const page = rows.slice(start, start + 50)
    return {
      chats: page,
      nextCursor: start + 50 < rows.length ? page.at(-1)!.id : null,
    }
  })
  await act(async () => directory.refreshChats(true))
  expect(directory.chats).toHaveLength(100)
  expect(directory.hasMoreChats).toBe(true)
  const moved = { ...rows.splice(115, 1)[0], ...newer, id: 'chat-115' }
  rows.unshift(moved)
  chats.mockClear()
  await act(async () => directory.loadMoreChats())
  expect(directory.hasMoreChats).toBe(false)
  expect(directory.chats).toHaveLength(130)
  expect(new Set(directory.chats.map((row) => row.id)).size).toBe(130)
  expect(directory.chats[0]).toEqual(moved)
  expect(chats.mock.calls.map(([cursor]) => cursor)).toEqual(['chat-99', undefined])
})

it.each(['remove', 'summary', 'refresh'] as const)(
  'preserves a later %s while merging the first page during pagination',
  async (change) => {
    const initial = Array.from({ length: 100 }, (_, index) => ({
      ...older,
      id: index === 0 ? older.id : `loaded-${index}`,
    }))
    chats.mockResolvedValueOnce({ chats: initial, nextCursor: 'more' })
    await act(async () => directory.refreshChats(true))
    const firstPage = deferred<{ chats: Chat[]; nextCursor: string | null }>()
    const incoming = { ...older, id: 'incoming' }
    chats
      .mockResolvedValueOnce({ chats: [incoming], nextCursor: null })
      .mockReturnValueOnce(firstPage.promise)
    let pending!: Promise<void>
    await act(async () => {
      pending = directory.loadMoreChats()
      await Promise.resolve()
    })
    await act(async () => {
      if (change === 'remove') {
        directory.removeChat(older.id)
        directory.removeChat(incoming.id)
      } else if (change === 'summary') {
        chat.mockResolvedValueOnce(newer)
        await directory.refreshChatSummary(older.id)
      } else {
        chats.mockResolvedValueOnce({ chats: [newer], nextCursor: null })
        await directory.refreshChats(true)
      }
    })
    await act(async () => {
      firstPage.resolve({ chats: [older, incoming], nextCursor: 'ignored' })
      await pending
    })
    if (change === 'remove') {
      expect(directory.chats.some((row) => [older.id, incoming.id].includes(row.id))).toBe(false)
    } else {
      expect(directory.chats.find((row) => row.id === older.id)).toEqual(newer)
    }
    if (change === 'refresh') expect(directory.chats).toEqual([newer])
    expect(directory.hasMoreChats).toBe(false)
  },
)

describe('applying a new message to its chat-list row', () => {
  const message = (senderId: string) => ({
    messageId: 'next',
    senderId,
    senderUsername: 'peer',
    createdAt: '2026-03-01T00:00:00Z',
    preview: 'hello',
  })
  beforeEach(async () => {
    await act(async () => {
      await directory.refreshChats()
    })
  })
  it('shows the next message from someone else and counts it unread without fetching', async () => {
    let applied = false
    await act(async () => {
      applied = directory.applyActivity('chat', '3', message('peer'))
    })
    expect(applied).toBe(true)
    expect(chat).not.toHaveBeenCalled()
    expect(directory.chats[0]).toMatchObject({
      lastSequence: '3',
      unreadCount: 3,
      activityAt: '2026-03-01T00:00:00Z',
      lastMessage: { id: 'next', sequence: '3', senderUsername: 'peer', bodyPreview: 'hello' },
    })
  })
  it('keeps the unread count for my own message', async () => {
    await act(async () => {
      directory.applyActivity('chat', '3', message(options.userId))
    })
    expect(directory.chats[0]).toMatchObject({ lastSequence: '3', unreadCount: 2 })
  })
  it('asks for a refresh after a missed message and ignores activity it already shows', async () => {
    let results: boolean[] = []
    await act(async () => {
      results = [
        directory.applyActivity('chat', '5', message('peer')),
        directory.applyActivity('chat', '2', message('peer')),
      ]
    })
    expect(results).toEqual([false, true])
    expect(directory.chats[0]).toMatchObject({ lastSequence: '2', unreadCount: 2 })
  })
  it('leaves the capped unread count to the server', async () => {
    chats.mockResolvedValueOnce({ chats: [{ ...older, unreadCount: 255 }], nextCursor: null })
    await act(async () => {
      await directory.refreshChats()
    })
    let applied = true
    await act(async () => {
      applied = directory.applyActivity('chat', '3', message('peer'))
    })
    expect(applied).toBe(false)
  })
})

describe('repairing rows in one batch', () => {
  const other: Chat = { ...older, id: 'other', activityAt: '2026-01-15T00:00:00Z' }
  const summaryOf = (row: Chat): ChatSummary => ({
    id: row.id,
    lastSequence: row.lastSequence,
    lastMessage: row.lastMessage ?? null,
    unreadCount: row.unreadCount ?? 0,
    unreadCountCapped: false,
    activityAt: row.activityAt,
    mutedForever: false,
    markedUnread: false,
  })
  beforeEach(async () => {
    chats.mockResolvedValueOnce({ chats: [older, other], nextCursor: null })
    await act(async () => {
      await directory.refreshChats()
    })
  })
  it('installs every returned row from one request and skips unreadable ones', async () => {
    chatSummaries.mockResolvedValueOnce([summaryOf(newer)])
    let superseded: unknown
    await act(async () => {
      superseded = await directory.refreshChatSummaries(['chat', 'other'])
    })
    expect(chatSummaries).toHaveBeenCalledTimes(1)
    expect(chatSummaries).toHaveBeenCalledWith(['chat', 'other'])
    expect(chat).not.toHaveBeenCalled()
    expect(superseded).toEqual([])
    expect(directory.chats.find((row) => row.id === 'chat')).toMatchObject({
      lastSequence: '3',
      lastMessage: { bodyPreview: 'new' },
      unreadCount: 0,
    })
    expect(directory.chats.find((row) => row.id === 'other')).toEqual(other)
  })
  it('does not restore a row removed while the batch was in flight', async () => {
    const response = deferred<ChatSummary[]>()
    chatSummaries.mockReturnValueOnce(response.promise)
    let pending!: Promise<unknown>
    await act(async () => {
      pending = directory.refreshChatSummaries(['chat', 'other'])
      directory.removeChat('chat')
    })
    await act(async () => {
      response.resolve([summaryOf(newer), summaryOf({ ...other, lastSequence: '9' })])
      await pending
    })
    expect(directory.chats.map((row) => row.id)).toEqual(['other'])
    expect(directory.chats[0].lastSequence).toBe('9')
  })
  it('reports rows a newer local value superseded so the caller can check them again', async () => {
    const response = deferred<ChatSummary[]>()
    chatSummaries.mockReturnValueOnce(response.promise)
    let pending!: Promise<unknown>
    await act(async () => {
      pending = directory.refreshChatSummaries(['chat'])
      directory.applyActivity('chat', '3', {
        messageId: 'live',
        senderId: 'peer',
        senderUsername: 'peer',
        createdAt: '2026-03-01T00:00:00Z',
        preview: 'live',
      })
    })
    let superseded: unknown
    await act(async () => {
      response.resolve([summaryOf({ ...older, lastSequence: '4' })])
      superseded = await pending
    })
    expect(superseded).toEqual([{ chatId: 'chat', lastSequence: '4' }])
    expect(directory.chats.find((row) => row.id === 'chat')?.lastMessage?.bodyPreview).toBe('live')
  })
  it('strips a preview at or below a personal fence from a batch row', async () => {
    chat.mockResolvedValue(older)
    await act(async () => directory.fencePreviews('chat', { cleared: '3' }))
    chatSummaries.mockResolvedValueOnce([summaryOf(newer)])
    await act(async () => {
      await directory.refreshChatSummaries(['chat'])
    })
    expect(directory.chats.find((row) => row.id === 'chat')?.lastMessage).toBeNull()
  })
})
