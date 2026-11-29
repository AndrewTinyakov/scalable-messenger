import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutgoingSocketFrame } from '../../shared/api/socket'
import { ChatRecovery, type RecoveryHistory } from './chatRecovery'
import { memoryStorage } from './chatRecovery.fixtures'
import type { HistorySnapshot } from './historySnapshot'
import type { Message } from './model'
import { LINGER_MS } from './streamLinger'

function chatMessage(chatId: string, sequence: string): Message {
  return {
    id: `${chatId}-${sequence}`,
    chatId,
    sequence,
    senderId: 'sender',
    body: sequence,
    createdAt: '2026-01-01T00:00:00Z',
  }
}

const emptyHistory: RecoveryHistory = {
  latest: async () => ({ messages: [] }),
  after: async () => ({ messages: [], hasMore: false, nextSequence: '0' }),
  older: async () => ({ messages: [] }),
}

function selectableRecovery(
  history: RecoveryHistory = emptyHistory,
  kinds: Record<string, 'GROUP' | 'DIRECT'> = {},
) {
  const frames: OutgoingSocketFrame[] = []
  const state = { selected: null as string | null, connected: true }
  const recovery = new ChatRecovery('device', memoryStorage())
  recovery.configure({
    history,
    context: (chatId) => ({
      selected: chatId === state.selected,
      readingHistory: false,
      removed: false,
      connected: state.connected,
      room: kinds[chatId] === 'DIRECT' ? 'user:me' : `group:${chatId}`,
      kind: kinds[chatId] ?? 'GROUP',
    }),
    changed: () => {},
    sendFrame: (frame) => {
      if (frame) frames.push(frame)
    },
    jumped: () => {},
    failed: () => {},
    recovered: () => {},
  })
  const select = (chatId: string | null, confirmed = true) => {
    state.selected = chatId
    recovery.onSelected(chatId)
    if (chatId && confirmed) recovery.onSubscribed(chatId)
  }
  const unsubscribed = () => sent().filter(([type]) => type === 'unsubscribe')
  const sent = () =>
    frames
      .filter((frame) => frame.type !== 'dismissed')
      .map((frame) => [
        frame.type,
        'chatId' in frame
          ? frame.chatId
          : (frame as { subscriptions?: { chatId: string }[] }).subscriptions?.[0].chatId,
      ])
  return { recovery, frames, state, select, sent, unsubscribed }
}

describe('ChatRecovery stream linger', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps a left group stream for two minutes and reuses it on return', () => {
    vi.useFakeTimers()
    const { recovery, select, sent } = selectableRecovery()
    recovery.onSocketOpened(null)
    select('a')
    select('b')
    expect(sent()).toEqual([
      ['subscribe_many', 'a'],
      ['subscribe_many', 'b'],
    ])
    select('a')
    expect(sent()).toEqual([
      ['subscribe_many', 'a'],
      ['subscribe_many', 'b'],
    ])
    vi.advanceTimersByTime(LINGER_MS - 1)
    expect(sent().at(-1)).toEqual(['subscribe_many', 'b'])
    vi.advanceTimersByTime(1)
    expect(sent().at(-1)).toEqual(['unsubscribe', 'b'])
    recovery.dispose()
  })

  it('keeps at most three lingering streams and drops the oldest first', () => {
    vi.useFakeTimers()
    const { recovery, select, sent, unsubscribed } = selectableRecovery()
    recovery.onSocketOpened(null)
    for (const chat of ['a', 'b', 'c', 'd', 'e']) select(chat)
    expect(unsubscribed()).toEqual([['unsubscribe', 'a']])
    const subscribes = sent().length
    for (const chat of ['b', 'c', 'd']) select(chat)
    expect(sent().length).toBe(subscribes)
    recovery.dispose()
  })

  it('drops a lingering stream early only when it averages more than three messages a second over ten seconds', async () => {
    vi.useFakeTimers()
    const { recovery, select, unsubscribed } = selectableRecovery()
    recovery.onSocketOpened(null)
    select('busy')
    select('other')
    let sequence = 0
    const burst = async (count: number, spacing: number) => {
      for (let i = 0; i < count; i += 1) {
        await recovery.onLive(chatMessage('busy', String(++sequence)), 'group:busy', () => true)
        vi.advanceTimersByTime(spacing)
      }
    }
    await burst(25, 40)
    vi.advanceTimersByTime(10_000)
    await burst(25, 40)
    expect(unsubscribed()).toEqual([])
    await burst(6, 100)
    expect(unsubscribed()).toEqual([['unsubscribe', 'busy']])
    recovery.dispose()
  })

  it('unsubscribes a group stream the gateway never confirmed instead of lingering on it', () => {
    vi.useFakeTimers()
    const { recovery, select, sent } = selectableRecovery()
    recovery.onSocketOpened(null)
    select('pending', false)
    select('other')
    select('pending')
    expect(sent()).toEqual([
      ['subscribe_many', 'pending'],
      ['unsubscribe', 'pending'],
      ['subscribe_many', 'other'],
      ['subscribe_many', 'pending'],
    ])
    recovery.dispose()
  })

  it('does not trust a late confirmation after cancelling an unconfirmed stream', () => {
    vi.useFakeTimers()
    const { recovery, select, unsubscribed } = selectableRecovery()
    recovery.onSocketOpened(null)
    select('a', false)
    select('b')
    select('a', false)
    recovery.onSubscribed('a')
    select('b')
    expect(unsubscribed()).toEqual([
      ['unsubscribe', 'a'],
      ['unsubscribe', 'a'],
    ])
    recovery.dispose()
  })

  it('unsubscribes direct chats at once and forgets lingering streams with the socket', () => {
    vi.useFakeTimers()
    const { recovery, select, sent } = selectableRecovery(emptyHistory, { direct: 'DIRECT' })
    recovery.onSocketOpened(null)
    select('direct')
    select('group')
    expect(sent()).toEqual([
      ['subscribe_many', 'direct'],
      ['unsubscribe', 'direct'],
      ['subscribe_many', 'group'],
    ])
    select('next')
    expect(sent().at(-1)).toEqual(['subscribe_many', 'next'])
    recovery.onSocketClosed()
    recovery.onSocketOpened('next')
    vi.advanceTimersByTime(LINGER_MS)
    expect(sent().filter(([type, chat]) => type === 'unsubscribe' && chat === 'group')).toEqual([])
    recovery.dispose()
  })

  function openingRace() {
    let resolveLatest: (page: HistorySnapshot) => void = () => {}
    const harness = selectableRecovery({
      ...emptyHistory,
      latest: () => new Promise((resolve) => (resolveLatest = resolve)),
      after: async (_chatId, sequence) => ({
        messages: [],
        hasMore: false,
        nextSequence: sequence,
      }),
    })
    return { ...harness, resolve: (page: HistorySnapshot) => resolveLatest(page) }
  }

  function snapshotThrough(sequence: string, messages: Message[]): HistorySnapshot {
    return {
      messages,
      coverageAfterSequence: '0',
      coverageThroughSequence: sequence,
      snapshotSequence: sequence,
      mutationSeq: '0',
      visibilitySeq: '0',
      clearedThroughSequence: '0',
      globalClearedThroughSequence: '0',
    }
  }

  it('replays stream frames that arrive during the opening history fetch above the fetched page', async () => {
    const { recovery, select, resolve } = openingRace()
    recovery.onSocketOpened(null)
    select('chat')
    const live = recovery.onLive(chatMessage('chat', '5'), 'group:chat', () => true)
    resolve(
      snapshotThrough(
        '4',
        ['1', '2', '3', '4'].map((sequence) => chatMessage('chat', sequence)),
      ),
    )
    await vi.waitFor(() =>
      expect(recovery.visibleWindows().chat?.map((row) => row.sequence)).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5',
      ]),
    )
    await live
    recovery.dispose()
  })
})
