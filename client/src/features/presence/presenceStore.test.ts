import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OutgoingSocketFrame } from '../../shared/api/socket'
import { MAX_WATCHED, PresenceStore, UNWATCH_DELAY_MS } from './presenceStore'

const id = (n: number) => `01ARZ3NDEKTSV4RRFFQ${String(n).padStart(7, '0')}`
const range = (from: number, count: number) => Array.from({ length: count }, (_, n) => id(from + n))
let sent: OutgoingSocketFrame[]
let store: PresenceStore
const sidebar = {}
const header = {}

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  store = new PresenceStore()
  store.connect((frame) => sent.push(frame))
})
afterEach(() => vi.useRealTimers())

const watches = () => sent.filter((frame) => frame.type === 'watch_presence')
const added = () => watches().flatMap((frame) => ('add' in frame ? (frame.add ?? []) : []))

it('watches a user once for every source and unwatches only after a delay', async () => {
  store.watch('sidebar', sidebar, [id(1), id(2)])
  store.watch('header', header, [id(1)])
  await vi.advanceTimersByTimeAsync(1000)
  expect(watches().at(-1)).toEqual({
    type: 'watch_presence',
    version: 1,
    add: [id(1), id(2)],
    remove: [],
  })
  store.watch('sidebar', sidebar, [])
  await vi.advanceTimersByTimeAsync(UNWATCH_DELAY_MS / 2)
  store.watch('sidebar', sidebar, [id(2)])
  await vi.advanceTimersByTimeAsync(UNWATCH_DELAY_MS * 2)
  expect(watches()).toHaveLength(2)
  store.watch('sidebar', sidebar, [])
  store.watch('header', header, [])
  await vi.advanceTimersByTimeAsync(UNWATCH_DELAY_MS + 1000)
  expect(watches().at(-1)).toMatchObject({
    add: [],
    remove: expect.arrayContaining([id(1), id(2)]),
  })
})

it('sends new users promptly while an unwatch is pending', async () => {
  store.watch('header', header, [id(1)])
  await vi.advanceTimersByTimeAsync(1000)
  store.watch('header', header, [])
  await vi.advanceTimersByTimeAsync(1000)
  store.watch('header', header, [id(2)])
  await vi.advanceTimersByTimeAsync(1000)
  expect(added()).toContain(id(2))
})

it('keeps each consumer of a source independent', async () => {
  const preview = {}
  const dialog = {}
  store.watch('members', dialog, [id(1)])
  store.watch('members', preview, [id(1), id(2)])
  store.watch('members', preview, [])
  await vi.advanceTimersByTimeAsync(UNWATCH_DELAY_MS + 2000)
  expect(added()).toContain(id(1))
  expect(watches().flatMap((frame) => frame.remove ?? [])).not.toContain(id(1))
})

it('fills the global cap with members before the sidebar and evicts only what it must', async () => {
  store.watch('header', header, [id(1)])
  store.watch('sidebar', sidebar, range(2000, 200))
  store.watch('members', {}, range(1000, 350))
  await vi.advanceTimersByTimeAsync(1000)
  expect(added()).toHaveLength(MAX_WATCHED)
  expect(added()).toContain(id(1))
  expect(added()).toEqual(expect.arrayContaining(range(1000, 350)))
  store.watch('members', {}, [])
  store.watch('sidebar', sidebar, range(3000, 20))
  await vi.advanceTimersByTimeAsync(1000)
  const last = watches().at(-1)!
  expect(last.add).toHaveLength(20)
  expect(last.remove).toHaveLength(20)
})

it('gives online count changes a turn while presence keeps changing', async () => {
  for (let n = 0; n < 5; n++) {
    store.watch('sidebar', sidebar, [id(100 + n)])
    if (n === 1) store.watchOnlineCount(id(9), 3)
    await vi.advanceTimersByTimeAsync(1000)
  }
  expect(sent.some((frame) => frame.type === 'watch_online_count')).toBe(true)
})

it('refreshes the online count after a membership change and coalesces rate-limit resyncs', async () => {
  store.watch('sidebar', sidebar, [id(1)])
  store.watchOnlineCount(id(9), 3)
  await vi.advanceTimersByTimeAsync(2000)
  const counts = () => sent.filter((frame) => frame.type === 'watch_online_count').length
  const before = counts()
  store.onEvent({
    type: 'member_removed',
    version: 1,
    chatId: id(9),
    memberId: id(5),
    eventId: id(6),
    room: `group:${id(9)}`,
    epoch: 'e',
    streamId: '1-0',
    seq: '2',
    userSeq: '1',
  } as never)
  await vi.advanceTimersByTimeAsync(1000)
  expect(counts()).toBe(before + 1)
  const resets = () => watches().filter((frame) => frame.reset).length
  const resetsBefore = resets()
  store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
  store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
  await vi.advanceTimersByTimeAsync(5000)
  expect(resets()).toBe(resetsBefore + 1)
})

it('waits out the rate-limit backoff and replays a refused release', async () => {
  store.watch('sidebar', sidebar, [id(1)])
  await vi.advanceTimersByTimeAsync(1000)
  const before = sent.length
  store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
  store.watch('sidebar', sidebar, [id(1), id(2)])
  await vi.advanceTimersByTimeAsync(2900)
  expect(sent.length).toBe(before)
  await vi.advanceTimersByTimeAsync(200)
  expect(sent[before]).toMatchObject({ type: 'watch_presence', reset: true, add: [id(1), id(2)] })
  store.setReleased(true)
  const released = sent.length
  store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
  await vi.advanceTimersByTimeAsync(3100)
  expect(sent.slice(released)).toEqual([
    { type: 'watch_presence', version: 1, reset: true, add: [] },
    { type: 'watch_online_count', version: 1 },
  ])
})

it('keeps a pending rate-limit replay when the tab returns', async () => {
  store.watchOnlineCount(id(9), 3)
  await vi.advanceTimersByTimeAsync(1000)
  store.setReleased(true)
  store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
  store.watchOnlineCount(undefined)
  await vi.advanceTimersByTimeAsync(100)
  store.setReleased(false)
  const before = sent.length
  await vi.advanceTimersByTimeAsync(5000)
  expect(sent.slice(before)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'watch_presence', reset: true }),
      { type: 'watch_online_count', version: 1 },
    ]),
  )
})

it('paces the online count with presence and keys it by group size', async () => {
  const chat = id(9)
  store.watchOnlineCount(chat, 3)
  await vi.advanceTimersByTimeAsync(1000)
  expect(sent.at(-1)).toEqual({ type: 'watch_online_count', version: 1, chatId: chat })
  store.watchOnlineCount(chat, 4)
  await vi.advanceTimersByTimeAsync(1000)
  expect(sent.filter((frame) => frame.type === 'watch_online_count')).toHaveLength(2)
})

it('resets the whole watch on reconnect, while released and after a rate limit', async () => {
  store.watch('sidebar', sidebar, [id(1)])
  store.watchOnlineCount(id(9), 2)
  await vi.advanceTimersByTimeAsync(2000)
  store.connect((frame) => sent.push(frame))
  expect(watches().at(-1)).toEqual({
    type: 'watch_presence',
    version: 1,
    reset: true,
    add: [id(1)],
  })
  store.setReleased(true)
  expect(watches().at(-1)).toEqual({ type: 'watch_presence', version: 1, reset: true, add: [] })
  expect(sent.at(-1)).toEqual({ type: 'watch_online_count', version: 1 })
  store.setReleased(false)
  await vi.advanceTimersByTimeAsync(1000)
  expect(sent.at(-1)).toEqual({ type: 'watch_online_count', version: 1, chatId: id(9) })
  const before = watches().length
  store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
  await vi.advanceTimersByTimeAsync(4000)
  expect(watches()).toHaveLength(before + 1)
  expect(watches().at(-1)).toMatchObject({ reset: true, add: [id(1)] })
})

it('keeps the latest status, unavailable users, counts and server timing', () => {
  const listener = vi.fn()
  store.subscribe(listener)
  store.onEvent({
    type: 'presence',
    version: 1,
    statuses: [{ userId: id(1), online: true }],
    unavailable: [id(2)],
  })
  store.watchOnlineCount(id(3), 2)
  store.onEvent({ type: 'online_count', version: 1, chatId: id(3), online: 1, members: 2 })
  store.onEvent({
    type: 'presence_config',
    version: 1,
    idleAfterHiddenMs: 1,
    idleAfterInputMs: 2000,
    releaseAfterHiddenMs: 3000,
  })
  const snapshot = store.getSnapshot()
  expect(snapshot.statuses.get(id(1))).toEqual({ userId: id(1), online: true })
  expect(snapshot.statuses.get(id(2))).toEqual({ userId: id(2), unavailable: true })
  expect(snapshot.onlineCounts.get(id(3))).toEqual({ online: 1, members: 2 })
  expect(store.config.idleAfterInputMs).toBe(2000)
  expect(listener).toHaveBeenCalledTimes(2)
})

it('asks again for refused users once a new chat may allow them', async () => {
  store.watch('header', header, [id(1), id(2)])
  await vi.advanceTimersByTimeAsync(1000)
  store.onEvent({
    version: 1,
    type: 'presence',
    statuses: [{ userId: id(2), online: true }],
    unavailable: [id(1)],
  })
  store.onEvent({
    version: 1,
    type: 'chat_created',
    chatId: id(9),
    userSeq: '1',
    eventId: 'e',
    room: 'user:x',
    epoch: '1',
    streamId: 's',
  } as Parameters<PresenceStore['onEvent']>[0])
  await vi.advanceTimersByTimeAsync(1000)
  expect(watches().at(-1)).toEqual({ type: 'watch_presence', version: 1, add: [id(1)], remove: [] })
})

it('sends a watch right after connecting and paces a steady stream to one a second', async () => {
  store.watch('header', header, [id(1)])
  await vi.advanceTimersByTimeAsync(0)
  expect(added()).toEqual([id(1)])
  for (let n = 2; n < 12; n++) {
    store.watch('header', header, [id(n)])
    await vi.advanceTimersByTimeAsync(0)
  }
  const burst = watches().length
  expect(burst).toBeLessThanOrEqual(5)
  await vi.advanceTimersByTimeAsync(3000)
  expect(watches().length - burst).toBeLessThanOrEqual(3)
})

it('asks again for refused users every minute, even without an event', async () => {
  store.watch('header', header, [id(1)])
  await vi.advanceTimersByTimeAsync(0)
  store.onEvent({ version: 1, type: 'presence', statuses: [], unavailable: [id(1)] })
  await vi.advanceTimersByTimeAsync(59_999)
  expect(added()).toEqual([id(1)])
  await vi.advanceTimersByTimeAsync(1)
  expect(added()).toEqual([id(1), id(1)])
  store.onEvent({ version: 1, type: 'presence', statuses: [{ userId: id(1), online: true }] })
  expect(store.getSnapshot().statuses.get(id(1))).toEqual({ userId: id(1), online: true })
})

it('sends the whole watch again after a failed watch', async () => {
  store.watch('header', header, [id(1)])
  await vi.advanceTimersByTimeAsync(0)
  store.onEvent({ version: 1, type: 'error', code: 'DEPENDENCY_UNAVAILABLE' } as Parameters<
    PresenceStore['onEvent']
  >[0])
  await vi.advanceTimersByTimeAsync(5000)
  expect(watches().at(-1)).toMatchObject({ reset: true, add: [id(1)] })
})

it('forgets a status once its user is no longer watched', async () => {
  store.watch('header', header, [id(1)])
  await vi.advanceTimersByTimeAsync(0)
  store.onEvent({ version: 1, type: 'presence', statuses: [{ userId: id(1), online: true }] })
  expect(store.getSnapshot().statuses.has(id(1))).toBe(true)
  store.watch('header', header, [])
  await vi.advanceTimersByTimeAsync(UNWATCH_DELAY_MS + 1000)
  expect(store.getSnapshot().statuses.has(id(1))).toBe(false)
})

describe('command-named watch failures', () => {
  const failed = (
    command: 'watch_presence' | 'watch_online_count' | 'subscribe',
    code = 'RATE_LIMITED',
  ) => store.onEvent({ type: 'error', version: 1, code, command })
  const counts = () => sent.filter((frame) => frame.type === 'watch_online_count')
  const resets = () => watches().filter((frame) => frame.reset)
  let jitter = 0

  beforeEach(() => {
    jitter = 0
    sent = []
    store = new PresenceStore(Date.now, () => jitter)
    store.connect((frame) => sent.push(frame))
  })

  const settle = async () => {
    store.watch('sidebar', sidebar, [id(1)])
    store.watchOnlineCount(id(9), 3)
    await vi.advanceTimersByTimeAsync(5000)
    sent = []
  }

  it('retries only the failed presence watch with the latest desired users', async () => {
    await settle()
    failed('watch_presence')
    store.watch('sidebar', sidebar, [id(1), id(2)])
    await vi.advanceTimersByTimeAsync(2999)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toEqual([{ type: 'watch_presence', version: 1, reset: true, add: [id(1), id(2)] }])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(counts()).toEqual([])
    expect(watches()).toHaveLength(1)
  })

  it('retries only the failed online count with the current group or clear', async () => {
    await settle()
    failed('watch_online_count', 'DEPENDENCY_UNAVAILABLE')
    store.watchOnlineCount(id(8), 4)
    store.watch('sidebar', sidebar, [id(1), id(2)])
    await vi.advanceTimersByTimeAsync(1000)
    expect(watches()).toEqual([{ type: 'watch_presence', version: 1, add: [id(2)], remove: [] }])
    expect(counts()).toEqual([])
    await vi.advanceTimersByTimeAsync(2000)
    expect(counts()).toEqual([{ type: 'watch_online_count', version: 1, chatId: id(8) }])
    expect(resets()).toEqual([])
    failed('watch_online_count')
    store.watchOnlineCount(undefined)
    await vi.advanceTimersByTimeAsync(6000)
    expect(counts().at(-1)).toEqual({ type: 'watch_online_count', version: 1 })
    expect(counts()).toHaveLength(2)
    expect(resets()).toEqual([])
  })

  it('retries a count even when the selection returns to the failed group', async () => {
    await settle()
    failed('watch_online_count')
    store.watchOnlineCount(id(8), 4)
    store.watchOnlineCount(id(9), 3)
    await vi.advanceTimersByTimeAsync(3000)
    expect(counts()).toEqual([{ type: 'watch_online_count', version: 1, chatId: id(9) }])
  })

  it('backs off each watch on its own, coalesces repeats and recovers after a quiet minute', async () => {
    await settle()
    const presenceAt: number[] = []
    const started = Date.now()
    for (const wait of [3000, 6000, 12_000, 24_000, 48_000, 48_000]) {
      failed('watch_presence')
      failed('watch_presence')
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(resets()).toHaveLength(presenceAt.length)
      await vi.advanceTimersByTimeAsync(1)
      presenceAt.push(Date.now() - started)
      expect(resets()).toHaveLength(presenceAt.length)
    }
    failed('watch_online_count')
    await vi.advanceTimersByTimeAsync(3000)
    expect(counts()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    jitter = 0.5
    failed('watch_presence')
    await vi.advanceTimersByTimeAsync(3499)
    expect(resets()).toHaveLength(presenceAt.length)
    await vi.advanceTimersByTimeAsync(1)
    expect(resets()).toHaveLength(presenceAt.length + 1)
  })

  it('keeps retries within the shared send pace', async () => {
    await settle()
    for (let tick = 0; tick < 200; tick++) {
      store.watch('header', header, [id(100 + tick)])
      if (tick % 10 === 0) failed(tick % 20 === 0 ? 'watch_presence' : 'watch_online_count')
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(sent.length).toBeLessThanOrEqual(4 + 20)
    expect(resets().length).toBeGreaterThan(0)
    expect(counts().length).toBeGreaterThan(0)
  })

  it('drops an old socket retry when the socket changes', async () => {
    await settle()
    failed('watch_presence')
    failed('watch_online_count')
    const old = sent
    store.connect(null)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(old).toEqual([])
    const fresh: OutgoingSocketFrame[] = []
    store.connect((frame) => fresh.push(frame))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(old).toEqual([])
    expect(fresh.filter((frame) => frame.type === 'watch_presence')).toEqual([
      { type: 'watch_presence', version: 1, reset: true, add: [id(1)] },
    ])
    expect(fresh.filter((frame) => frame.type === 'watch_online_count')).toEqual([
      { type: 'watch_online_count', version: 1, chatId: id(9) },
    ])
  })

  it('defers expired removals to the pending presence retry without rearming them', async () => {
    await settle()
    store.watch('sidebar', sidebar, [])
    await vi.advanceTimersByTimeAsync(UNWATCH_DELAY_MS - 1000)
    failed('watch_presence')
    const schedule = vi.spyOn(globalThis, 'setTimeout')
    try {
      await vi.advanceTimersByTimeAsync(1500)
      expect(schedule.mock.calls.some(([, delay]) => delay === 0)).toBe(false)
      expect(watches()).toEqual([])
      await vi.advanceTimersByTimeAsync(1500)
      expect(resets()).toEqual([{ type: 'watch_presence', version: 1, reset: true, add: [] }])
    } finally {
      schedule.mockRestore()
    }
  })

  it('keeps the retry history when the same socket is released and resumed', async () => {
    await settle()
    failed('watch_presence')
    await vi.advanceTimersByTimeAsync(3000)
    store.setReleased(true)
    store.setReleased(false)
    await vi.advanceTimersByTimeAsync(1000)
    sent = []

    failed('watch_presence')
    await vi.advanceTimersByTimeAsync(5999)
    expect(resets()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(resets()).toHaveLength(1)
  })

  it('replays a failed release without bypassing the backoff when the tab returns', async () => {
    await settle()
    store.setReleased(true)
    sent = []
    failed('watch_presence')
    await vi.advanceTimersByTimeAsync(3000)
    expect(sent).toEqual([{ type: 'watch_presence', version: 1, reset: true, add: [] }])
    failed('watch_online_count')
    store.setReleased(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(watches().at(-1)).toEqual({
      type: 'watch_presence',
      version: 1,
      reset: true,
      add: [id(1)],
    })
    expect(counts()).toEqual([])
    await vi.advanceTimersByTimeAsync(2000)
    expect(counts()).toEqual([{ type: 'watch_online_count', version: 1, chatId: id(9) }])
  })

  it('ignores failures of other commands and keeps the legacy resync for unnamed ones', async () => {
    await settle()
    failed('subscribe')
    store.onEvent({
      type: 'error',
      version: 1,
      code: 'RATE_LIMITED',
      command: 'watch_presence',
      requestId: id(5),
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sent).toEqual([])
    store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(resets()).toHaveLength(1)
    expect(counts()).toHaveLength(1)
  })

  it('does not retry watches refused for other reasons', async () => {
    await settle()
    failed('watch_presence', 'INVALID_FRAME')
    failed('watch_online_count', 'UNAUTHORIZED')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent).toEqual([])
  })

  it('evicts the earlier group count when a retried count moves to a newer group', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.onEvent({
      type: 'membership_changed',
      version: 1,
      chatId: id(9),
      eventId: id(6),
      room: `group:${id(9)}`,
      epoch: 'e',
      streamId: '1-0',
      seq: '2',
    } as never)
    failed('watch_online_count')
    await vi.advanceTimersByTimeAsync(1000)
    store.watchOnlineCount(id(8), 4)
    await vi.advanceTimersByTimeAsync(2000)
    expect(counts()).toEqual([{ type: 'watch_online_count', version: 1, chatId: id(8) }])
    expect(store.getSnapshot().onlineCounts.has(id(9))).toBe(false)
  })

  it('keeps a due retry within the pace when the tab is released before it is sent', async () => {
    await settle()
    for (let toggle = 0; toggle < 8; toggle++) store.setReleased(toggle % 2 === 0)
    failed('watch_presence')
    failed('watch_online_count')
    sent = []
    for (let step = 0; step < 200 && resets().length === 0; step++)
      await vi.advanceTimersByTimeAsync(50)
    expect(sent).toEqual([{ type: 'watch_presence', version: 1, reset: true, add: [id(1)] }])
    store.setReleased(true)
    await vi.advanceTimersByTimeAsync(900)
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(sent.length).toBeGreaterThan(1)
  })

  it('detaches from a sender that refuses a frame without spending the pace', async () => {
    const refused: OutgoingSocketFrame[] = []
    store = new PresenceStore(Date.now, () => 0)
    store.connect((frame) => {
      refused.push(frame)
      return false
    })
    for (let n = 1; n < 8; n++) {
      store.watch('header', header, [id(n)])
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(refused).toHaveLength(1)
    sent = []
    store.connect((frame) => sent.push(frame))
    for (let n = 10; n < 13; n++) {
      store.watch('header', header, [id(n)])
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(watches()).toHaveLength(4)
  })

  it('evicts the earlier group count when a released retry clears it', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    failed('watch_online_count')
    store.setReleased(true)
    store.watchOnlineCount(id(8), 4)
    await vi.advanceTimersByTimeAsync(5000)
    expect(counts().at(-1)).toEqual({ type: 'watch_online_count', version: 1 })
    store.setReleased(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(counts().at(-1)).toEqual({ type: 'watch_online_count', version: 1, chatId: id(8) })
    expect(store.getSnapshot().onlineCounts.has(id(9))).toBe(false)
  })

  it('sends no count while released when the open group changes membership', async () => {
    await settle()
    store.setReleased(true)
    sent = []
    const live = { version: 1, room: `group:${id(9)}`, epoch: 'e', streamId: '1-0' } as const
    store.onEvent({ ...live, type: 'membership_changed', chatId: id(9), eventId: id(6), seq: '2' })
    store.onEvent({
      ...live,
      type: 'member_removed',
      chatId: id(9),
      memberId: id(5),
      eventId: id(7),
      seq: '3',
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sent).toEqual([])
  })

  it('keeps the sender call depth flat across legacy resyncs', async () => {
    const limit = Error.stackTraceLimit
    Error.stackTraceLimit = Infinity
    try {
      const depths: number[] = []
      store = new PresenceStore(Date.now, () => 0)
      store.connect((frame) => {
        depths.push(new Error().stack!.split('\n').length)
        sent.push(frame)
      })
      for (let resync = 0; resync < 30; resync++) {
        store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
        await vi.advanceTimersByTimeAsync(4000)
      }
      expect(Math.max(...depths.slice(-5))).toBeLessThanOrEqual(Math.max(...depths.slice(0, 5)))
    } finally {
      Error.stackTraceLimit = limit
    }
  })

  it('keeps only the watched group count however a release, clear and switch interleave', async () => {
    const cached = () => [...store.getSnapshot().onlineCounts.keys()]
    const count = (chatId: string) =>
      store.onEvent({ type: 'online_count', version: 1, chatId, online: 1, members: 3 })
    await settle()
    count(id(9))
    store.setReleased(true)
    expect(cached()).toEqual([id(9)])
    store.watchOnlineCount(id(8), 4)
    count(id(9))
    await vi.advanceTimersByTimeAsync(1000)
    store.setReleased(false)
    await vi.advanceTimersByTimeAsync(2000)
    expect(counts().at(-1)).toEqual({ type: 'watch_online_count', version: 1, chatId: id(8) })
    expect(cached()).toEqual([])
    count(id(8))
    failed('watch_online_count')
    store.setReleased(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(counts().at(-1)).toEqual({ type: 'watch_online_count', version: 1 })
    expect(cached()).toEqual([id(8)])
    store.watchOnlineCount(id(9), 3)
    store.setReleased(false)
    await vi.advanceTimersByTimeAsync(2000)
    expect(counts().at(-1)).toEqual({ type: 'watch_online_count', version: 1, chatId: id(9) })
    expect(cached()).toEqual([])
  })

  it('keeps the active count watch while a replacement waits behind a presence retry', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    const membership = (eventId: string) =>
      store.onEvent({
        type: 'membership_changed',
        version: 1,
        room: `group:${id(9)}`,
        epoch: 'e',
        streamId: '1-0',
        chatId: id(9),
        eventId,
        seq: '2',
      })
    failed('watch_presence')
    await vi.advanceTimersByTimeAsync(2000)
    const before = counts().length
    for (let n = 0; n < 4; n++) {
      membership(id(20 + n))
      await vi.advanceTimersByTimeAsync(1)
    }
    expect(counts().length - before).toBe(4)
    await vi.advanceTimersByTimeAsync(995)
    store.watchOnlineCount(id(8), 4)
    sent = []
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toEqual([{ type: 'watch_presence', version: 1, reset: true, add: [id(1)] }])
    await vi.advanceTimersByTimeAsync(100)
    store.watchOnlineCount(id(9), 3)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(counts()).toEqual([])
    expect(store.getSnapshot().onlineCounts.get(id(9))).toEqual({ online: 2, members: 3 })
  })

  it('keeps updates for the group still watched while its replacement is unsent', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.watchOnlineCount(id(8), 4)
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 3, members: 3 })
    store.watchOnlineCount(id(9), 3)
    expect(store.getSnapshot().onlineCounts.get(id(9))).toEqual({ online: 3, members: 3 })
  })

  it('ignores a late count for a group that is no longer wanted', async () => {
    await settle()
    store.watchOnlineCount(id(8), 4)
    await vi.advanceTimersByTimeAsync(2000)
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.onEvent({ type: 'online_count', version: 1, chatId: id(8), online: 1, members: 4 })
    expect([...store.getSnapshot().onlineCounts.keys()]).toEqual([id(8)])
  })

  it('keeps the count of a group whose watch only flickers off before the flush', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.watchOnlineCount(undefined)
    store.watchOnlineCount(id(9), 3)
    await vi.advanceTimersByTimeAsync(2000)
    expect(store.getSnapshot().onlineCounts.get(id(9))).toEqual({ online: 2, members: 3 })
    expect(counts()).toEqual([])
  })

  it('releases at once after a membership resend when no retry is pending', async () => {
    await settle()
    store.onEvent({
      type: 'membership_changed',
      version: 1,
      room: `group:${id(9)}`,
      epoch: 'e',
      streamId: '1-0',
      chatId: id(9),
      eventId: id(6),
      seq: '2',
    })
    store.setReleased(true)
    expect(sent).toEqual([
      { type: 'watch_presence', version: 1, reset: true, add: [] },
      { type: 'watch_online_count', version: 1 },
    ])
  })

  it('does not restart the backoff for an error that arrives after its retry is due', async () => {
    await settle()
    for (let n = 0; n < 8; n++) store.setReleased(n % 2 === 0)
    failed('watch_presence')
    failed('watch_online_count')
    sent = []
    for (let step = 0; step < 200 && resets().length === 0; step++)
      await vi.advanceTimersByTimeAsync(50)
    expect(counts()).toEqual([])
    const late = Date.now()
    failed('watch_online_count')
    for (let step = 0; step < 100 && counts().length === 0; step++)
      await vi.advanceTimersByTimeAsync(100)
    expect(counts()).toHaveLength(1)
    expect(Date.now() - late).toBeLessThan(2000)
  })

  it('charges a reset once when its count frame is refused after the presence frame', async () => {
    let accepted = 0
    store = new PresenceStore(Date.now, () => 0)
    store.setReleased(true)
    store.connect((frame) => {
      if (frame.type === 'watch_online_count') return false
      accepted++
      return true
    })
    expect(accepted).toBe(1)
    store.setReleased(false)
    sent = []
    store.connect((frame) => sent.push(frame))
    for (let n = 10; n < 14; n++) {
      store.watch('header', header, [id(n)])
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(sent).toHaveLength(3)
  })

  it('drops a cleared group count once the selection moves on while released', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.setReleased(true)
    expect(store.getSnapshot().onlineCounts.has(id(9))).toBe(true)
    store.watchOnlineCount(id(8), 4)
    store.watchOnlineCount(id(9), 3)
    expect(store.getSnapshot().onlineCounts.has(id(9))).toBe(false)
  })

  it('drops a count whose watch ended with the socket once another chat is open', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.connect(null)
    store.watchOnlineCount(undefined)
    store.connect((frame) => sent.push(frame))
    store.watchOnlineCount(id(9), 3)
    expect(store.getSnapshot().onlineCounts.has(id(9))).toBe(false)
  })

  it('keeps the live group count when its replacement is refused', async () => {
    let refusing = false
    store = new PresenceStore(Date.now, () => jitter)
    store.connect((frame) => !refusing && sent.push(frame))
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    refusing = true
    store.watchOnlineCount(id(8), 4)
    await vi.advanceTimersByTimeAsync(2000)
    store.watchOnlineCount(id(9), 3)
    expect(store.getSnapshot().onlineCounts.get(id(9))).toEqual({ online: 2, members: 3 })
  })

  it('keeps the accepted group count through a legacy resync until its replacement is sent', async () => {
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.watchOnlineCount(id(8), 4)
    store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
    sent = []
    await vi.advanceTimersByTimeAsync(3000)
    expect(sent).toEqual([{ type: 'watch_presence', version: 1, reset: true, add: [id(1)] }])
    store.watchOnlineCount(id(9), 3)
    expect(store.getSnapshot().onlineCounts.get(id(9))).toEqual({ online: 2, members: 3 })
    await vi.advanceTimersByTimeAsync(2000)
    expect(counts()).toEqual([{ type: 'watch_online_count', version: 1, chatId: id(9) }])
  })

  it('resends the count after a legacy resync even when the group is unchanged', async () => {
    await settle()
    store.onEvent({ type: 'error', version: 1, code: 'RATE_LIMITED' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(counts()).toEqual([{ type: 'watch_online_count', version: 1, chatId: id(9) }])
  })

  it('keeps the accepted group count when a release accepts the presence reset but refuses the clear', async () => {
    let refusing = false
    store = new PresenceStore(Date.now, () => jitter)
    store.connect((frame) => !(refusing && frame.type === 'watch_online_count') && sent.push(frame))
    await settle()
    store.onEvent({ type: 'online_count', version: 1, chatId: id(9), online: 2, members: 3 })
    store.watchOnlineCount(id(8), 4)
    refusing = true
    store.setReleased(true)
    expect(sent).toEqual([{ type: 'watch_presence', version: 1, reset: true, add: [] }])
    store.watchOnlineCount(id(9), 3)
    expect(store.getSnapshot().onlineCounts.get(id(9))).toEqual({ online: 2, members: 3 })
  })

  it('resends a membership count change that a release and restore interrupt before it is paced', async () => {
    await settle()
    failed('watch_presence')
    await vi.advanceTimersByTimeAsync(2980)
    for (const chatId of [id(8), id(9), id(8), id(9)]) {
      store.watchOnlineCount(chatId, 3)
      await vi.advanceTimersByTimeAsync(1)
    }
    store.onEvent({
      type: 'membership_changed',
      version: 1,
      room: `group:${id(9)}`,
      epoch: 'e',
      streamId: '1-0',
      chatId: id(9),
      eventId: id(6),
      seq: '2',
    })
    store.setReleased(true)
    for (let step = 0; step < 100 && !resets().some((frame) => frame.add?.length === 0); step++)
      await vi.advanceTimersByTimeAsync(50)
    const released = counts().length
    store.setReleased(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(counts().slice(released)).toEqual([
      { type: 'watch_online_count', version: 1, chatId: id(9) },
    ])
  })
})
