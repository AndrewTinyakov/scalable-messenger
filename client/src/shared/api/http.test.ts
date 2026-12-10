import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, retryWait } from './http'

const session = {
  user: { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', username: 'alice' },
  deviceId: 'device',
}
const authenticated = api.forSession(session)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('HTTP transport', () => {
  it('keeps the change cursor apart from the mutation sequence a history page is fenced by', async () => {
    const page = {
      changes: [],
      lastSeq: '5',
      nextSeq: '5',
      resetRequired: false,
      snapshotSequence: '5',
      mutationSeq: '0',
      visibilitySeq: '0',
      clearedThroughSequence: '0',
      globalClearedThroughSequence: '0',
    }
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () => Response.json(page)),
    )
    await expect(authenticated.messageChanges(session.user.id, '0')).resolves.toMatchObject({
      lastSeq: '5',
      mutationSeq: '0',
    })
  })

  it('decodes bounded chat summaries with sender usernames and rejects malformed previews', async () => {
    const id = session.user.id
    const message = {
      id,
      sequence: '7',
      senderId: id,
      senderUsername: 'katya',
      createdAt: '2026-11-04T10:00:00Z',
      bodyPreview: 'Хорошо',
      deleted: false,
    }
    const chat = {
      id,
      kind: 'GROUP',
      members: [],
      memberCount: 2,
      lastSequence: '7',
      lastMessage: message,
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(chat))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.chat(id)).resolves.toEqual({
      unreadCount: 0,
      unreadCountCapped: false,
      ...chat,
    })
    for (const lastMessage of [
      { ...message, senderUsername: undefined },
      { ...message, bodyPreview: 'x'.repeat(161) },
      { ...message, deleted: true },
      { ...message, sequence: 7 },
      { ...message, extra: true },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...chat, lastMessage }))
      await expect(authenticated.chat(id)).rejects.toThrow('Invalid response from server')
    }
    fetch.mockResolvedValueOnce(Response.json({ ...chat, lastMessage: null }))
    await expect(authenticated.chat(id)).resolves.toMatchObject({ lastMessage: null })
  })

  it('retries a summary repair after a transient failure', async () => {
    vi.useFakeTimers()
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ message: 'Unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ summaries: [] }))
    vi.stubGlobal('fetch', fetch)
    const repaired = authenticated.chatSummaries(['01ARZ3NDEKTSV4RRFFQ69G5FAW'])
    await vi.advanceTimersByTimeAsync(1000)
    await expect(repaired).resolves.toEqual([])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('posts bounded summary repairs and accepts only requested rows without members', async () => {
    const requested = ['01ARZ3NDEKTSV4RRFFQ69G5FAW', '01ARZ3NDEKTSV4RRFFQ69G5FAX']
    const summary = {
      id: requested[0],
      lastSequence: '9',
      lastMessage: {
        id: requested[1],
        sequence: '8',
        senderId: session.user.id,
        senderUsername: 'alice',
        createdAt: '2026-11-04T10:00:00Z',
        bodyPreview: 'Edited',
        deleted: false,
      },
      unreadCount: 1,
      unreadCountCapped: false,
      activityAt: '2026-11-04T10:00:00Z',
      pinnedRank: null,
      mutedUntil: null,
      mutedForever: false,
      markedUnread: false,
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ summaries: [summary] }),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.chatSummaries(requested)).resolves.toEqual([summary])
    const [url, init] = fetch.mock.calls[0]
    expect(String(url)).toMatch(/\/v1\/chats\/summaries$/)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ chatIds: requested })
    for (const summaries of [
      [{ ...summary, id: '01ARZ3NDEKTSV4RRFFQ69G5FAY' }],
      [summary, summary],
      [{ ...summary, members: [] }],
      [{ ...summary, lastMessage: undefined }],
      [{ ...summary, unreadCount: 257 }],
      [{ ...summary, lastSequence: 9 }],
      [{ ...summary, lastMessage: { ...summary.lastMessage, bodyPreview: '' } }],
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ summaries }))
      await expect(authenticated.chatSummaries(requested)).rejects.toThrow(
        'Invalid response from server',
      )
    }
  })

  it('accepts certified sparse and empty history while rejecting inconsistent coverage', async () => {
    const id = session.user.id
    const row = {
      id,
      chatId: id,
      senderId: id,
      sequence: '8',
      body: 'Visible',
      createdAt: '2026-11-04T10:00:00Z',
    }
    const page = {
      messages: [row],
      nextSequence: '10',
      hasMore: false,
      snapshotSequence: '10',
      mutationSeq: '2',
      visibilitySeq: '1',
      clearedThroughSequence: '3',
      globalClearedThroughSequence: '0',
      coverageAfterSequence: '3',
      coverageThroughSequence: '10',
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(page))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.messages(id, '3')).resolves.toMatchObject(page)
    fetch.mockResolvedValueOnce(Response.json({ ...page, messages: [] }))
    await expect(authenticated.messages(id, '3')).resolves.toMatchObject({
      messages: [],
      nextSequence: '10',
    })
    for (const fields of [
      { visibilitySeq: undefined },
      { snapshotSequence: 10 },
      { coverageAfterSequence: '11' },
      { coverageThroughSequence: '7' },
      { clearedThroughSequence: '8' },
      { snapshotSequence: '9', coverageThroughSequence: '10' },
      { messages: [row, row] },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...page, ...fields }))
      await expect(authenticated.messages(id, '3')).rejects.toThrow('Invalid response from server')
    }
  })

  it('uses the scoped authenticated deletion operation and validates its accepted identity', async () => {
    const id = session.user.id
    const result = {
      operationId: id,
      scope: 'SELF',
      target: 'MESSAGES',
      clearedThroughSequence: '0',
      seq: '0',
      visibilitySeq: '1',
      state: 'COMPLETED',
      deletedRows: '1',
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(result))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.delete(id, id, 'SELF', 'MESSAGES', [id])).resolves.toEqual(result)
    expect(fetch.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ requestId: id, scope: 'SELF', target: 'MESSAGES', messageIds: [id] }),
      headers: { 'X-Messenger-CSRF': '1' },
    })
    fetch.mockResolvedValueOnce(
      Response.json({ ...result, operationId: '01ARZ3NDEKTSV4RRFFQ69G5FAW' }),
    )
    await expect(authenticated.delete(id, id, 'SELF', 'MESSAGES', [id])).rejects.toThrow(
      'Invalid response from server',
    )
  })

  it('resolves bounded viewer identities and rejects unsolicited rows', async () => {
    const id = session.user.id
    const snapshot = {
      messages: [],
      snapshotSequence: '10',
      mutationSeq: '2',
      visibilitySeq: '1',
      clearedThroughSequence: '0',
      globalClearedThroughSequence: '0',
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(snapshot))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.resolveMessages(id, [id])).resolves.toEqual(snapshot)
    fetch.mockResolvedValueOnce(
      Response.json({
        ...snapshot,
        messages: [
          {
            id: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
            chatId: id,
            senderId: id,
            sequence: '8',
            body: 'Other row',
            createdAt: '2026-11-04T10:00:00Z',
          },
        ],
      }),
    )
    await expect(authenticated.resolveMessages(id, [id])).rejects.toThrow(
      'Invalid response from server',
    )
    expect(() =>
      authenticated.resolveMessages(
        id,
        Array.from({ length: 101 }, (_, index) => String(index)),
      ),
    ).toThrow('Choose at most 100 messages')
  })
  it('loads the requested author and rejects a response for another user', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(session.user))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.user(session.user.id)).resolves.toEqual(session.user)
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining(`/v1/users/${session.user.id}`),
      expect.objectContaining({
        credentials: 'include',
        headers: expect.objectContaining({ 'X-Messenger-User': session.user.id }),
      }),
    )
    await expect(authenticated.user('01ARZ3NDEKTSV4RRFFQ69G5FAW')).rejects.toThrow(
      'Invalid response from server',
    )
  })
  it('validates group member pages and preserves the exclusive user cursor', async () => {
    const cursor = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
    const page = { members: [session.user], nextCursor: cursor }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(page))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.groupMembers('chat/id', cursor)).resolves.toEqual(page)
    const url = new URL(fetch.mock.calls[0][0] as string, 'http://localhost')
    expect(url.pathname).toBe('/api/v1/chats/chat%2Fid/members')
    expect(url.searchParams.get('afterUserId')).toBe(cursor)
    expect(url.searchParams.get('limit')).toBe('50')
    for (const malformed of [
      { ...page, nextCursor: 'not-a-user-id' },
      { members: page.members },
      { ...page, members: [{ id: cursor, username: '' }] },
      { ...page, unexpected: true },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(malformed))
      await expect(authenticated.groupMembers('chat')).rejects.toThrow(
        'Invalid response from server',
      )
    }
  })

  it('removes a member through the authenticated mutation transport', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.removeGroupMember('chat/id', 'user/id')).resolves.toBeUndefined()
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/chat%2Fid/members/user%2Fid'),
      expect.objectContaining({
        method: 'DELETE',
        credentials: 'include',
        headers: expect.objectContaining({
          'X-Messenger-CSRF': '1',
          'X-Messenger-User': session.user.id,
          'X-Messenger-Device': session.deviceId,
        }),
      }),
    )
  })
  it('releases a stalled authenticated request so recovery can retry', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          })
        }),
    )
    vi.stubGlobal('fetch', fetch)
    const stalled = fetch.getMockImplementation()!
    fetch
      .mockImplementationOnce(stalled)
      .mockResolvedValue(Response.json({ chats: [], nextCursor: null }))
    const failed = authenticated.chats()
    await vi.advanceTimersByTimeAsync(15000)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(failed).resolves.toMatchObject({ chats: [] })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps authentication requests out of caches and rejects credential redirects', async () => {
    const session = {
      user: { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', username: 'alice' },
      deviceId: 'device',
    }
    const fetch = vi.fn(async () => new Response(JSON.stringify(session), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    await expect(api.login('alice', 'password', 'device')).resolves.toEqual(session)
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        cache: 'no-store',
        redirect: 'error',
        credentials: 'include',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Messenger-CSRF': '1' },
      }),
    )
  })

  it('restores the cookie session without a stale expected identity', async () => {
    const status = {
      userId: session.user.id,
      username: session.user.username,
      deviceId: session.deviceId,
    }
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify(status)))
    vi.stubGlobal('fetch', fetch)
    await expect(api.session()).resolves.toEqual(status)
    expect(fetch.mock.calls[0][1]).toEqual(
      expect.objectContaining({ credentials: 'include', headers: {} }),
    )
  })

  it('captures the identity of the caller even when another tab switches the session', async () => {
    const identity = { user: { ...session.user }, deviceId: session.deviceId }
    const original = api.forSession(identity)
    identity.user.id = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
    identity.deviceId = 'other-device'
    const switched = api.forSession(identity)
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(JSON.stringify({ chats: [], nextCursor: null })),
    )
    vi.stubGlobal('fetch', fetch)
    await original.chats()
    await switched.chats()
    expect(fetch.mock.calls[0][1]?.headers).toEqual({
      'X-Messenger-User': session.user.id,
      'X-Messenger-Device': session.deviceId,
    })
    expect(fetch.mock.calls[1][1]?.headers).toEqual({
      'X-Messenger-User': identity.user.id,
      'X-Messenger-Device': identity.deviceId,
    })
  })

  it('rejects authentication responses that expose a session credential', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ...session, token: 'a'.repeat(43) }))),
    )
    await expect(api.login('alice', 'password', 'device')).rejects.toThrow(
      'Invalid response from server',
    )
  })

  it('uses the same protected transport for authenticated operations without a response body', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.logout()).resolves.toBeUndefined()
    await expect(authenticated.addGroupMembers('chat/id', ['member'])).resolves.toBeUndefined()
    for (const [, options] of fetch.mock.calls)
      expect(options).toEqual(
        expect.objectContaining({
          cache: 'no-store',
          redirect: 'error',
          credentials: 'include',
          headers: expect.objectContaining({
            'X-Messenger-CSRF': '1',
            'X-Messenger-User': session.user.id,
            'X-Messenger-Device': session.deviceId,
          }),
        }),
      )
    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/chat%2Fid/members'),
      expect.any(Object),
    )
  })

  it('reports server error details consistently for no-content operations', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ detail: 'Membership changed' }), { status: 403 }),
      ),
    )
    const result = authenticated.addGroupMembers('chat', ['member'])
    await expect(result).rejects.toBeInstanceOf(ApiError)
    await expect(result).rejects.toThrow('Membership changed')
  })

  it('rejects malformed history before it can enter recovery state', async () => {
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              messages: [
                {
                  id,
                  chatId: id,
                  sequence: 'not-a-sequence',
                  senderId: id,
                  body: 'Hello',
                  createdAt: '2026-09-28T10:00:00Z',
                },
              ],
              nextSequence: '1',
              hasMore: false,
            }),
            { status: 200 },
          ),
      ),
    )
    await expect(authenticated.latestMessages(id)).rejects.toThrow('Invalid response from server')
  })

  it('rejects history for another chat and malformed saved send results', async () => {
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
    const other = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            messages: [
              {
                id,
                chatId: other,
                sequence: '1',
                senderId: id,
                body: 'Hello',
                createdAt: '2026-09-28T10:00:00Z',
              },
            ],
            nextSequence: '1',
            hasMore: false,
          }),
          { status: 200 },
        ),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(authenticated.latestMessages(id)).rejects.toThrow('Invalid response from server')
    fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'SAVED', chatId: id, messageId: 'bad-id' }), {
        status: 200,
      }),
    )
    await expect(authenticated.sendStatus(id)).rejects.toThrow('Invalid response from server')
  })

  it('rejects an invalid chat cursor before another page is requested', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ chats: [], nextCursor: 'bad/cursor' }), { status: 200 }),
      ),
    )
    await expect(authenticated.chats()).rejects.toThrow('Invalid response from server')
  })

  it('accepts uppercase chat kinds and rejects lowercase wire values', async () => {
    const id = session.user.id
    for (const kind of ['DIRECT', 'GROUP', 'direct', 'group']) {
      const chat = { id, kind, members: [], memberCount: 1, lastSequence: '0' }
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(chat)),
      )
      if (kind === 'DIRECT' || kind === 'GROUP') {
        await expect(authenticated.chat(id)).resolves.toEqual({
          unreadCount: 0,
          unreadCountCapped: false,
          ...chat,
        })
      } else {
        await expect(authenticated.chat(id)).rejects.toThrow('Invalid response from server')
      }
    }
  })

  it('accepts each uppercase send lookup result with its required fields', async () => {
    const id = session.user.id
    for (const result of [
      { status: 'UNKNOWN' },
      { status: 'SAVED', chatId: id, messageId: id, sequence: '9007199254740993' },
      { status: 'REJECTED', chatId: id, reason: 'NOT_A_MEMBER' },
    ]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(result)),
      )
      await expect(authenticated.sendStatus(id)).resolves.toEqual(result)
    }
  })

  it('rejects send statuses that cannot be committed request results', async () => {
    const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
    for (const result of [
      { status: 'unknown' },
      { status: 'saved', chatId: id, messageId: id, sequence: '1' },
      { status: 'rejected', reason: 'NOT_A_MEMBER' },
      { status: 'SAVED', chatId: id, messageId: id },
      { status: 'SAVED', chatId: id, messageId: id, sequence: '1', reason: 'NOT_A_MEMBER' },
      { status: 'REJECTED' },
      { status: 'REJECTED', reason: 'MAYBE' },
      { status: 'REJECTED', reason: 'NOT_A_MEMBER', messageId: id },
      { status: 'REJECTED', reason: 'NOT_A_MEMBER', sequence: '1' },
      { status: 'UNKNOWN', chatId: id },
      { status: 'UNKNOWN', reason: 'NOT_A_MEMBER' },
    ]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify(result), { status: 200 })),
      )
      await expect(authenticated.sendStatus(id)).rejects.toThrow('Invalid response from server')
    }
  })
})

describe('silent HTTP recovery', () => {
  it('adds up to half again above the larger of Retry-After and the exponential wait', () => {
    expect(retryWait(0, 1000, () => 0)).toBe(1000)
    expect(retryWait(0, 1000, () => 0.5)).toBe(1250)
    expect(retryWait(0, 1000, () => 1)).toBe(1500)
    expect(retryWait(2, 1000, () => 0)).toBe(2000)
    expect(retryWait(2, 1000, () => 1)).toBe(3000)
    expect(retryWait(1, 0, () => 0.5)).toBe(1250)
    expect(retryWait(6, 0, () => 1)).toBe(30000)
    expect(retryWait(0, 25000, () => 1)).toBe(30000)
  })

  it('waits for Retry-After on history and summary 429s and retries network and 503 errors', async () => {
    vi.useFakeTimers()
    try {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '2' } }))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ chats: [], nextCursor: null }))
      vi.stubGlobal('fetch', fetch)
      const result = authenticated.chats()
      await vi.advanceTimersByTimeAsync(1999)
      expect(fetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(10000)
      await expect(result).resolves.toMatchObject({ chats: [] })
      expect(fetch).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds rate-limit retries', async () => {
    vi.useFakeTimers()
    try {
      const fetch = vi.fn<typeof globalThis.fetch>()
      for (let i = 0; i < 6; i++) fetch.mockResolvedValueOnce(new Response(null, { status: 429 }))
      fetch.mockResolvedValueOnce(new Response(null, { status: 403 }))
      vi.stubGlobal('fetch', fetch)
      const outcome = authenticated.chats().catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(120000)
      expect(await outcome).toMatchObject({ status: 429 })
      expect(fetch).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not replay a failed explicit mutation', async () => {
    vi.useFakeTimers()
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }))
      vi.stubGlobal('fetch', fetch)
      const outcome = authenticated.deleteChat(session.user.id).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(20000)
      expect(await outcome).toMatchObject({ status: 503 })
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

it('does not replay a group creation whose server outcome is uncertain', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  await expect(authenticated.createGroup('test', [])).rejects.toMatchObject({ status: 503 })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('cancels a ticket fetch with its owner signal', async () => {
  const controller = new AbortController()
  const fetch = vi.fn<typeof globalThis.fetch>(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      }),
  )
  vi.stubGlobal('fetch', fetch)
  const outcome = authenticated.wsTicket(controller.signal).catch((error: unknown) => error)
  controller.abort(new Error('owner closed'))
  expect(await outcome).toMatchObject({ message: 'owner closed' })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('caps a huge Retry-After and cancels the retry wait', async () => {
  vi.useFakeTimers()
  try {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(null, { status: 429, headers: { 'Retry-After': '999999999999' } }),
    )
    vi.stubGlobal('fetch', fetch)
    const outcome = authenticated.chats().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(29999)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60000)
    expect(await outcome).toMatchObject({ status: 429 })
    expect(fetch).toHaveBeenCalledTimes(4)
  } finally {
    vi.useRealTimers()
  }
})

it('cancels a ticket rate-limit wait before another attempt', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  try {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 429 }))
    vi.stubGlobal('fetch', fetch)
    const outcome = authenticated.wsTicket(controller.signal).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort(new Error('connection closed'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(await outcome).toMatchObject({ message: 'connection closed' })
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it('never replays member removal after losing its response', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new TypeError('response lost')
  })
  vi.stubGlobal('fetch', fetch)
  await expect(authenticated.removeGroupMember(session.user.id, session.user.id)).rejects.toThrow(
    'response lost',
  )
  expect(fetch).toHaveBeenCalledTimes(1)
})

describe('account security transport', () => {
  const active = {
    id: 'a'.repeat(64),
    deviceLabel: 'Chrome on macOS',
    createdAt: '2026-11-01T10:00:00Z',
    lastUsedAt: '2026-11-17T10:00:00Z',
    current: true,
  }

  it('exposes the problem code and field errors and ignores unknown codes', async () => {
    const problem = (body: unknown, status = 400) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body, { status })),
      )
    problem({
      status: 400,
      detail: 'Use letters, digits, or underscore',
      code: 'VALIDATION_FAILED',
      errors: [{ field: 'username', message: 'Use letters, digits, or underscore' }, { field: 1 }],
    })
    const invalid = await api.register('bad name', 'password', 'device').catch((cause) => cause)
    expect(invalid).toBeInstanceOf(ApiError)
    expect(invalid.code).toBe('VALIDATION_FAILED')
    expect(invalid.fieldError('username')).toBe('Use letters, digits, or underscore')
    expect(invalid.fieldErrors).toHaveLength(1)
    problem({ status: 409, detail: 'Taken', code: 'SOMETHING_NEW' }, 409)
    const unknown = await api.register('alice', 'password', 'device').catch((cause) => cause)
    expect(unknown).toMatchObject({ status: 409, code: null, fieldErrors: [], message: 'Taken' })
  })

  it('does not retry locked-out credential submissions', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ detail: 'Too many attempts. Try again later.' }), {
          status: 429,
          headers: { 'Retry-After': '900' },
        }),
    )
    vi.stubGlobal('fetch', fetch)
    await expect(api.login('alice', 'password', 'device')).rejects.toMatchObject({
      status: 429,
      retryAfter: 900000,
      message: 'Too many attempts. Try again later.',
    })
    await expect(
      authenticated.changePassword('old-password', 'new-password'),
    ).rejects.toBeInstanceOf(ApiError)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1][1]?.headers).toEqual({
      'Content-Type': 'application/json',
      'X-Messenger-CSRF': '1',
      'X-Messenger-User': session.user.id,
      'X-Messenger-Device': session.deviceId,
    })
  })

  it('decodes active sessions strictly', async () => {
    const respond = (body: unknown) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body)),
      )
    respond({ sessions: [active] })
    await expect(authenticated.sessions()).resolves.toEqual([active])
    for (const body of [
      { sessions: [{ ...active, id: 'A'.repeat(64) }] },
      { sessions: [{ ...active, deviceLabel: '' }] },
      { sessions: [{ ...active, lastUsedAt: 'yesterday' }] },
      { sessions: [{ ...active, token: 'secret' }] },
      { sessions: [active, active] },
      { sessions: [active, { ...active, id: 'b'.repeat(64) }] },
      { sessions: null },
    ]) {
      respond(body)
      await expect(authenticated.sessions()).rejects.toThrow('Invalid response from server')
    }
    respond({ revokedSessions: 2 })
    await expect(authenticated.revokeOtherSessions()).resolves.toBe(2)
    respond({ revokedSessions: -1 })
    await expect(authenticated.revokeOtherSessions()).rejects.toThrow(
      'Invalid response from server',
    )
  })
})
