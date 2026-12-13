import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PendingSend } from './model'
import { QUEUED_RECOVERY_MS, SendRequests, type SendResult } from './sendRequests'
import {
  chatId,
  draftChatId,
  id,
  memoryStorage,
  messageId,
  opened,
  pending,
  QUEUE_KEY,
  recipientId,
  resolvedChatId,
  setup,
  storedSends,
} from './sendRequests.fixtures'

afterEach(() => vi.useRealTimers())

describe('send requests', () => {
  it('holds later persisted intents behind a queued request until its SQL result is known', async () => {
    vi.useFakeTimers()
    const fixture = setup([pending(id(1), 'queued'), pending(id(2))])
    fixture.adapters.now = Date.now
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent).toEqual([])
    fixture.requests.saved(id(1), chatId, messageId)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(2)])
  })

  it('retries lost confirmations with the same ID, then holds the chat for Try again', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(10000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1), id(1), id(1), id(1)])
    expect(fixture.requests.list().map((send) => send.status)).toEqual(['retryable', 'sending'])
    await vi.advanceTimersByTimeAsync(60000)
    expect(fixture.sent).toHaveLength(4)
    await fixture.requests.retry(id(1))
    expect(fixture.sent.at(-1)?.requestId).toBe(id(1))
    fixture.requests.saved(id(1), chatId, messageId)
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.sent.at(-1)?.body).toBe('second')
  })

  it('hands a save found by the confirmation watchdog to the resolver', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    const resolved = vi.fn()
    fixture.requests.resolved = resolved
    fixture.requests.start(chatId, 'first')
    fixture.statuses.mockImplementation(async (ids: string[]) =>
      ids.map((requestId) => ({
        requestId,
        result: { status: 'SAVED' as const, chatId, messageId, sequence: '7' },
      })),
    )
    await vi.advanceTimersByTimeAsync(10000)
    expect(resolved).toHaveBeenCalledOnce()
    expect(resolved.mock.calls[0][0]).toEqual([expect.objectContaining({ chatId })])
  })

  it('offers Try again after bounded status outages without publishing a later intent', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.statuses.mockRejectedValue(new TypeError('status unavailable'))
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    await vi.advanceTimersByTimeAsync(60000)
    expect(fixture.requests.list().map((send) => send.status)).toEqual(['retryable', 'sending'])
    expect(fixture.sent.map((send) => send.body)).toEqual(['first'])
  })

  it('holds unknown publication ahead of its successor and polls queued UNKNOWN after reconnect', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.requests.unknown(id(1))
    await vi.advanceTimersByTimeAsync(10000)
    expect(fixture.sent.map((send) => send.body)).toEqual(['first', 'first'])
    fixture.requests.queued(id(1))
    fixture.requests.disconnected()
    fixture.statuses.mockClear()
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(10000)
    expect(fixture.sent.map((send) => send.body)).toEqual(['first', 'first'])
    expect(fixture.statuses.mock.calls.map(([requestIds]) => requestIds)).toEqual([
      [id(1), id(2)],
      [id(1)],
    ])
    fixture.requests.saved(id(1), chatId, messageId)
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.sent.at(-1)?.body).toBe('second')
  })

  it('polls a queued send with growing intervals instead of resending it on UNKNOWN', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    await fixture.requests.reconcile(true)
    const start = Date.now()
    const polledAt: number[] = []
    fixture.statuses.mockImplementation(async (ids: string[]) => {
      polledAt.push(Date.now() - start)
      return ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } }))
    })
    fixture.requests.start(chatId, 'first')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(120000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1)])
    expect(polledAt).toEqual([10000, 30000, 60000, 90000, 120000])
    expect(fixture.requests.list()[0].status).toBe('queued')
  })

  it('jitters queued polls within a fifth of the interval from the queued frame', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    await fixture.requests.reconcile(true)
    fixture.adapters.random = () => 0
    const start = Date.now()
    const polledAt: number[] = []
    fixture.statuses.mockImplementation(async (ids: string[]) => {
      polledAt.push(Date.now() - start)
      return ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } }))
    })
    fixture.requests.start(chatId, 'first')
    await vi.advanceTimersByTimeAsync(1000)
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(60000)
    expect(polledAt).toEqual([9000, 25000, 49000])
  })

  it('spreads the first check after a queued frame instead of keeping the dispatch deadline', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    await fixture.requests.reconcile(true)
    fixture.adapters.random = () => 0.9
    const start = Date.now()
    const polledAt: number[] = []
    fixture.statuses.mockImplementation(async (ids: string[]) => {
      polledAt.push(Date.now() - start)
      return ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } }))
    })
    fixture.requests.start(chatId, 'first')
    await vi.advanceTimersByTimeAsync(2000)
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(11599)
    expect(polledAt).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(polledAt).toEqual([13600])
  })

  it('offers Send again for a send queued past the recovery bound and keeps polling meanwhile', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    await fixture.requests.reconcile(true)
    const start = Date.now()
    const polledAt: number[] = []
    fixture.statuses.mockImplementation(async (ids: string[]) => {
      polledAt.push(Date.now() - start)
      return ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } }))
    })
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_MS - 1)
    expect(fixture.requests.list()[0]).toMatchObject({ status: 'queued' })
    expect(fixture.requests.list()[0].overdue).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(fixture.requests.list().map((send) => [send.status, send.overdue])).toEqual([
      ['queued', true],
      ['sending', undefined],
    ])
    expect(storedSends(fixture.values)[0]).toMatchObject({ status: 'queued', overdue: true })
    await vi.advanceTimersByTimeAsync(30000)
    expect(polledAt).toEqual([10000, 30000, 60000, 90000, 120000, 150000])
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1)])
  })

  it('resends an overdue queued send with its request ID ahead of later sends in its lane', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_MS)
    await fixture.requests.retry(id(1))
    expect(fixture.status).toHaveBeenCalledWith(id(1))
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1), id(1)])
    expect(fixture.requests.list().map((send) => [send.status, send.overdue])).toEqual([
      ['queued', undefined],
      ['sending', undefined],
    ])
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1), id(1)])
    fixture.requests.queued(id(1))
    fixture.requests.saved(id(1), chatId, messageId)
    expect(fixture.requests.list()[0]).not.toHaveProperty('overdue')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.sent.map((send) => send.body)).toEqual(['first', 'first', 'second'])
  })

  it('resends an overdue lane head even while a queued sibling is being polled', async () => {
    vi.useFakeTimers()
    const fixture = setup([], { batching: true })
    fixture.adapters.now = Date.now
    fixture.statuses.mockImplementation(async (ids: string[]) =>
      ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } })),
    )
    fixture.disconnect()
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.connect()
    await fixture.requests.reconcile()
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['first', 'second']])
    fixture.requests.queued(id(1))
    fixture.requests.queued(id(2))
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_MS)
    const before = fixture.sent.length
    await fixture.requests.retry(id(1))
    expect(fixture.sent.slice(before).map((send) => send.requestId)).toEqual([id(1)])
  })

  it('republishes a queued lane prefix as ordered single frames', async () => {
    vi.useFakeTimers()
    const fixture = setup([], { batching: true })
    fixture.adapters.now = Date.now
    fixture.disconnect()
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.connect()
    await fixture.requests.reconcile()
    await vi.advanceTimersByTimeAsync(75)
    fixture.requests.queued(id(1))
    fixture.requests.queued(id(2))
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_MS)
    const before = fixture.frames.length
    await fixture.requests.retry(id(2))
    expect(fixture.frames.slice(before)).toEqual([['first'], ['second']])
  })

  it('keeps a republished queued send polling when the gateway rejects the frame', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.statuses.mockImplementation(async (ids: string[]) =>
      ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } })),
    )
    fixture.requests.start(chatId, 'first')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_MS)
    await fixture.requests.retry(id(1))
    fixture.requests.retryable(id(1), 'Invalid frame')
    const afterManual = fixture.sent.length
    await fixture.requests.reconcile(true)
    const polls = fixture.statuses.mock.calls.length
    await vi.advanceTimersByTimeAsync(5 * 60000)
    expect(fixture.requests.list()[0].status).toBe('queued')
    expect(fixture.sent).toHaveLength(afterManual)
    expect(fixture.statuses.mock.calls.length).toBeGreaterThan(polls)
    expect(fixture.statuses.mock.calls.at(-1)?.[0]).toContain(id(1))
  })

  it('returns a lost manual resend to polling without resending automatically', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.statuses.mockImplementation(async (ids: string[]) =>
      ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } })),
    )
    fixture.requests.start(chatId, 'first')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_MS)
    await fixture.requests.retry(id(1))
    const afterManual = fixture.sent.length
    await vi.advanceTimersByTimeAsync(5 * 60000)
    expect(fixture.sent).toHaveLength(afterManual)
    expect(fixture.requests.list()[0].status).toBe('queued')
    expect(fixture.statuses).toHaveBeenCalled()
  })

  it('keeps the recovery clock of a queued send across a reload', async () => {
    vi.useFakeTimers()
    const first = setup()
    first.adapters.now = Date.now
    first.requests.start(chatId, 'first')
    first.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(60000)
    const reloaded = setup(storedSends(first.values))
    reloaded.adapters.now = Date.now
    expect(reloaded.requests.list()[0].queuedAt).toBe(storedSends(first.values)[0].queuedAt)
    await vi.advanceTimersByTimeAsync(QUEUED_RECOVERY_MS - 60000)
    expect(reloaded.requests.list()[0]).toMatchObject({ status: 'queued', overdue: true })
  })

  it('does not resend a queued send before the recovery bound', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.requests.start(chatId, 'first')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(60000)
    await fixture.requests.retry(id(1))
    expect(fixture.status).not.toHaveBeenCalled()
    expect(fixture.sent).toHaveLength(1)
  })

  it('restores an overdue queued send and polls it after reload', async () => {
    vi.useFakeTimers()
    const fixture = setup([{ ...pending(id(1), 'queued'), overdue: true }, pending(id(2))])
    fixture.adapters.now = Date.now
    expect(fixture.requests.list()[0]).toMatchObject({ status: 'queued', overdue: true })
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(10000)
    expect(fixture.sent).toEqual([])
    await fixture.requests.retry(id(1))
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1)])
  })

  it('keeps a queued send pending past the confirmation window and saves it when SQL does', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.statuses.mockImplementation(async (ids: string[]) =>
      ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } })),
    )
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(180000)
    expect(fixture.requests.list().map((send) => send.status)).toEqual(['queued', 'sending'])
    expect(fixture.sent.map((send) => send.body)).toEqual(['first'])
    fixture.statuses.mockImplementation(async (ids: string[]) =>
      ids.map((requestId) => ({
        requestId,
        result: { status: 'SAVED' as const, chatId, messageId, sequence: '7' },
      })),
    )
    await vi.advanceTimersByTimeAsync(30000)
    expect(fixture.requests.list()[0].status).toBe('saved')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.sent.map((send) => send.body)).toEqual(['first', 'second'])
  })

  it('still resends an unqueued send that the status lookup reports as UNKNOWN', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.statuses.mockImplementation(async (ids: string[]) =>
      ids.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' as const } })),
    )
    fixture.requests.start(chatId, 'first')
    await vi.advanceTimersByTimeAsync(10000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1), id(1)])
  })

  it('keeps other chats moving when an active send is forgotten', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.requests.start(chatId, 'removed')
    fixture.requests.start(resolvedChatId, 'retained')
    fixture.requests.forget(chatId)
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.sent.map((send) => send.body)).toEqual(['removed', 'retained'])
  })

  it('waits for SQL save before publishing the next intent even after queue confirmation', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.body)).toEqual(['first'])
    fixture.requests.saved(id(1), chatId, messageId)
    expect(fixture.sent.map((send) => send.body)).toEqual(['first', 'second'])
  })

  it('paces 200 immediate intents in order and keeps transient retries pending with the same ID', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.adapters.now = Date.now
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      if (fixture.sent.length === 1) fixture.requests.transient(send.requestId)
      else fixture.requests.saved(send.requestId, chatId, messageId)
    }
    for (let index = 0; index < 200; index++)
      expect(fixture.requests.start(chatId, String(index))).toEqual({ ok: true })
    expect(fixture.sent).toHaveLength(1)
    expect(fixture.requests.list().every((send) => send.status === 'sending')).toBe(true)
    await vi.advanceTimersByTimeAsync(20000)
    expect(fixture.sent.map((send) => send.body)).toEqual([
      '0',
      ...Array.from({ length: 200 }, (_, i) => String(i)),
    ])
    expect(new Set(fixture.sent.map((send) => send.requestId)).size).toBe(200)
    expect(fixture.requests.list().every((send) => send.status === 'saved')).toBe(true)
  })

  it('retains unsent intents through disconnect and reload without showing a failure at capacity', async () => {
    vi.useFakeTimers()
    const fixture = setup()
    fixture.disconnect()
    for (let index = 0; index < 256; index++)
      expect(fixture.requests.start(chatId, 'waiting')).toEqual({ ok: true })
    expect(fixture.requests.start(chatId, 'keep in composer')).toEqual({ ok: false })
    expect(fixture.sent).toEqual([])
    const reloaded = opened(new SendRequests('relay.user.device', fixture.adapters))
    fixture.adapters.now = Date.now
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      reloaded.saved(send.requestId, chatId, messageId)
    }
    fixture.connect()
    await reloaded.reconcile(true)
    await vi.advanceTimersByTimeAsync(20000)
    expect(fixture.sent).toHaveLength(256)
    expect(fixture.sent.map((send) => send.requestId)).toEqual(
      Array.from({ length: 256 }, (_, index) => id(index + 1)),
    )
    expect(reloaded.list().every((send) => send.status === 'saved')).toBe(true)
  })

  it('retains reply identity and request fingerprint through storage and unknown retries, then removes deleted-chat intents', async () => {
    const fixture = setup()
    fixture.requests.start(chatId, 'A reply', messageId)
    const original = fixture.sent[0]
    const reloaded = opened(new SendRequests('relay.user.device', fixture.adapters))
    await reloaded.reconcile(true)
    expect(fixture.sent[1]).toMatchObject({
      requestId: original.requestId,
      body: 'A reply',
      replyToMessageId: messageId,
    })
    reloaded.forget(chatId)
    await reloaded.reconcile(true)
    expect(fixture.sent).toHaveLength(2)
    expect(reloaded.list()).toEqual([])
    expect(storedSends(fixture.values)).toEqual([])
    expect(JSON.parse(fixture.values.get(QUEUE_KEY)!).retired).toContain(original.requestId)
  })

  it('keeps forward sources and exact bodies through storage, and refuses forwards that also reply', async () => {
    const fixture = setup()
    const source = { chatId: messageId, messageId, authorId: messageId }
    expect(fixture.requests.start(chatId, '  spaced  ', undefined, source).ok).toBe(true)
    expect(fixture.sent[0]).toMatchObject({
      body: '  spaced  ',
      forwardFromChatId: messageId,
      forwardFromMessageId: messageId,
      forwardedFromUserId: messageId,
    })
    const reloaded = opened(new SendRequests('relay.user.device', fixture.adapters))
    expect(reloaded.list()[0]).toMatchObject({ forwardFromMessageId: messageId })
    expect(fixture.requests.start(chatId, 'x', messageId, source).ok).toBe(false)
    expect(fixture.requests.start(`draft:${messageId}`, 'x', undefined, source).ok).toBe(false)
  })

  it('counts message limits in Unicode codepoints', () => {
    const fixture = setup()
    expect(fixture.requests.start(chatId, '😀'.repeat(4000))).toEqual({ ok: true })
    expect(fixture.sent[0].body).toBe('😀'.repeat(4000))
    expect(fixture.requests.start(chatId, '😀'.repeat(4001))).toEqual({ ok: false })
  })

  it('discards malformed stored requests and deduplicates retries without losing valid work', async () => {
    const test = setup()
    const valid = pending(id(1000), 'retryable')
    test.values.set(
      QUEUE_KEY,
      JSON.stringify([
        null,
        'invalid',
        {},
        { ...valid, status: 'unexpected' },
        { ...valid, requestId: 'bad-id' },
        { ...valid, requestId: id(1001), body: {} },
        { ...valid, requestId: id(1004), chatId: 'bad-id' },
        { ...valid, requestId: id(1005), messageId: 'bad-id' },
        { ...valid, requestId: id(1006), chatId: 'draft:bad-id', recipientId: 'bad-id' },
        { ...valid, requestId: id(1002), createdAt: 'not a date' },
        { ...valid, requestId: id(1003), chatId: draftChatId, recipientId: id(10007) },
        valid,
        valid,
      ]),
    )
    const requests = opened(new SendRequests('relay.user.device', test.adapters))
    test.statuses.mockImplementation(async (requestIds) => {
      if (requestIds.includes('bad-id')) throw new Error('Invalid request IDs')
      return requestIds.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' } }))
    })
    expect(requests.list()).toEqual([valid])
    await requests.reconcile(true)
    expect(test.statuses).toHaveBeenCalledWith([id(1000)])
    expect(test.sent.map((send) => send.requestId)).toEqual([id(1000)])
  })

  it('persists a request before sending and keeps saved after a late queued frame', () => {
    const fixture = setup()
    const send = vi.fn((item: PendingSend) => {
      expect(storedSends(fixture.values)).toEqual([item])
    })
    const requests = new SendRequests('relay.user.device', {
      storage: memoryStorage(fixture.values),
      queueId: 'tab',
      statuses: fixture.statuses,
      status: fixture.status,
      send,
      isConnected: () => true,
      createId: () => id(1),
      now: () => Date.parse('2026-09-28T10:00:00Z'),
      random: () => 0.5,
      onChange: () => {},
    })
    requests.open()
    expect(requests.start(chatId, ' Hello ')).toEqual({ ok: true })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ requestId: id(1), body: 'Hello' }))
    expect(requests.saved(id(1), chatId, messageId)).toEqual({ chatId: chatId })
    requests.queued(id(1))
    expect(requests.list()).toEqual([
      expect.objectContaining({ requestId: id(1), messageId, status: 'saved' }),
    ])
    expect(storedSends(fixture.values)).toEqual([])
  })

  it('checks status before a manual unknown retry and reuses the request ID', async () => {
    const fixture = setup([pending(id(7), 'retryable')])
    fixture.status.mockResolvedValue({ status: 'UNKNOWN' })
    await fixture.requests.retry(id(7))
    expect(fixture.status).toHaveBeenCalledWith(id(7))
    expect(fixture.sent).toEqual([expect.objectContaining({ requestId: id(7), body: 'Hello' })])
    expect(fixture.requests.list()[0]).toEqual(
      expect.objectContaining({ requestId: id(7), status: 'sending' }),
    )
  })

  it('checks unresolved requests in batches of 100 and resolves saved statuses', async () => {
    const fixture = setup(Array.from({ length: 101 }, (_, index) => pending(id(index))))
    fixture.statuses.mockImplementation(async (requestIds) =>
      requestIds.map((requestId) => ({
        requestId,
        result: { status: 'SAVED' as const, chatId: chatId, messageId: messageId },
      })),
    )
    const outcomes = await fixture.requests.reconcile()
    expect(fixture.statuses.mock.calls.map(([requestIds]) => requestIds.length)).toEqual([100, 1])
    expect(outcomes).toHaveLength(101)
    expect(fixture.requests.list()).toHaveLength(101)
    expect(fixture.requests.list().every((send) => send.status === 'saved')).toBe(true)
    expect(storedSends(fixture.values)).toEqual([])
  })

  it('ignores duplicate status and frame results', async () => {
    const fixture = setup([pending(id(1))])
    fixture.statuses.mockResolvedValue([
      { requestId: id(1), result: { status: 'SAVED', chatId: chatId, messageId: messageId } },
    ])
    expect(await fixture.requests.reconcile()).toEqual([{ chatId: chatId }])
    expect(fixture.requests.saved(id(1), chatId, messageId)).toBeUndefined()
    fixture.requests.queued(id(1))
    expect(await fixture.requests.reconcile()).toEqual([])
    expect(fixture.changes).toHaveLength(1)
  })

  it('reports direct draft resolution from a saved frame and status lookup', async () => {
    const first = setup([{ ...pending(id(1), 'sending', draftChatId), recipientId: recipientId }])
    expect(first.requests.saved(id(1), resolvedChatId, messageId)).toEqual({
      chatId: resolvedChatId,
      draftChatId: draftChatId,
    })
    const second = setup([
      { ...pending(id(2), 'retryable', draftChatId), recipientId: recipientId },
    ])
    second.status.mockResolvedValue({
      status: 'SAVED',
      chatId: resolvedChatId,
      messageId: messageId,
    })
    expect(await second.requests.retry(id(2))).toEqual({
      chatId: resolvedChatId,
      draftChatId: draftChatId,
    })
  })

  it('keeps rejected UI and stored states lowercase after an uppercase lookup result', async () => {
    const fixture = setup([pending(id(1))])
    fixture.statuses.mockResolvedValue([
      { requestId: id(1), result: { status: 'REJECTED', reason: 'NOT_A_MEMBER' } },
    ])
    await fixture.requests.reconcile()
    expect(fixture.requests.list()[0]).toMatchObject({
      status: 'rejected',
      reason: 'NOT_A_MEMBER',
    })
    expect(storedSends(fixture.values)[0].status).toBe('rejected')
  })

  it('polls a queued request after reconnect instead of resending it', async () => {
    const fixture = setup([pending(id(1), 'queued')])
    await fixture.requests.reconcile(true)
    expect(fixture.sent).toEqual([])
    expect(fixture.statuses).toHaveBeenCalledOnce()
    expect(fixture.requests.list()[0].status).toBe('queued')
  })

  it('polls a queued request after a failed reconnect lookup instead of resending it', async () => {
    const fixture = setup([pending(id(1), 'queued'), pending(id(2), 'retryable', resolvedChatId)])
    fixture.statuses.mockRejectedValue(new TypeError('status unavailable'))
    await fixture.requests.reconcile(true)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(2)])
    expect(fixture.requests.list().map((send) => send.status)).toEqual(['queued', 'sending'])
  })

  it('keeps reconnect retry intent when a status poll is already in flight', async () => {
    const fixture = setup([pending(id(1))])
    let resolveStatus!: (value: { requestId: string; result: SendResult }[]) => void
    fixture.statuses.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve
        }),
    )
    const inFlight = fixture.requests.reconcile()
    expect(await fixture.requests.reconcile(true)).toEqual([])
    expect(fixture.sent).toEqual([])
    resolveStatus([{ requestId: id(1), result: { status: 'UNKNOWN' } }])
    await inFlight
    await Promise.resolve()
    expect(fixture.sent).toEqual([expect.objectContaining({ requestId: id(1) })])
    expect(fixture.statuses).toHaveBeenCalledTimes(2)
  })

  it('ignores an old status result after the queue is reopened', async () => {
    const fixture = setup([pending(id(1))])
    let resolveStatus!: (value: { requestId: string; result: SendResult }[]) => void
    fixture.statuses.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve
        }),
    )
    const inFlight = fixture.requests.reconcile()
    fixture.requests.close()
    fixture.requests.open()
    const changes = fixture.changes.length
    resolveStatus([{ requestId: id(1), result: { status: 'REJECTED' } }])
    await inFlight
    expect(fixture.changes).toHaveLength(changes)
    expect(fixture.requests.list()[0].status).toBe('sending')
  })

  it('spreads the status backoff twenty percent either side of its base', async () => {
    for (const [random, wait] of [
      [0, 24000],
      [1, 36000],
    ] as const) {
      const fixture = setup([pending(id(1))])
      fixture.adapters.random = () => random
      fixture.statuses.mockRejectedValueOnce(new Error('Status unavailable'))
      await fixture.requests.reconcile()
      fixture.advanceTime(wait - 1)
      await fixture.requests.reconcile()
      expect(fixture.statuses).toHaveBeenCalledTimes(1)
      fixture.advanceTime(1)
      await fixture.requests.reconcile()
      expect(fixture.statuses).toHaveBeenCalledTimes(2)
    }
  })

  it('keeps reconnect retry intent through status backoff', async () => {
    const fixture = setup([pending(id(1))])
    fixture.statuses.mockRejectedValueOnce(new Error('Status unavailable'))
    await fixture.requests.reconcile()
    await fixture.requests.reconcile(true)
    fixture.advanceTime(30000)
    await fixture.requests.reconcile()
    expect(fixture.sent).toEqual([expect.objectContaining({ requestId: id(1) })])
  })

  it('keeps retry intent when the socket disconnects before every resend', async () => {
    vi.useFakeTimers()
    const fixture = setup([pending(id(1)), pending(id(2))])
    fixture.adapters.now = Date.now
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      fixture.disconnect()
    }
    await fixture.requests.reconcile(true)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1)])
    fixture.connect()
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      fixture.requests.saved(send.requestId, chatId, messageId)
    }
    await fixture.requests.reconcile()
    await vi.advanceTimersByTimeAsync(200)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1), id(1), id(2)])
  })
})
