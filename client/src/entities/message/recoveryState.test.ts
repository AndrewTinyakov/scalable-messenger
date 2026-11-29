import { expect, it } from 'vitest'
import { memoryStorage } from './chatRecovery.fixtures'
import type { HistorySnapshot } from './historySnapshot'
import type { Message } from './model'
import { RecoveryBatch } from './recoveryBatch'
import type { RecoveryRuntime } from './recoveryRuntime'
import { RecoveryState } from './recoveryState'

function row(sequence: string): Message {
  return {
    id: `m-${sequence}`,
    chatId: 'chat',
    sequence,
    senderId: 'sender',
    body: sequence,
    createdAt: '2026-01-01T00:00:00Z',
  }
}

function snapshot(through: string, messages: Message[]): HistorySnapshot {
  return {
    messages,
    coverageAfterSequence: '0',
    coverageThroughSequence: through,
    snapshotSequence: through,
    mutationSeq: '0',
    visibilitySeq: '0',
    clearedThroughSequence: '0',
    globalClearedThroughSequence: '0',
  }
}

function openingState(): RecoveryState {
  const storage = memoryStorage()
  const batch = new RecoveryBatch(
    storage,
    () => ({}) as RecoveryRuntime,
    () => false,
  )
  return new RecoveryState('device', storage, batch)
}

it.each([
  ['an empty page', '0', [] as string[]],
  ['an older page', '4', ['1', '2', '3', '4']],
])(
  'an opening page keeps live messages above its snapshot after %s',
  (_name, through, pageSequences) => {
    const state = openingState()
    const live = row(String(BigInt(through) + 1n))
    state.receive('chat', [live], true, false)
    const page = pageSequences.map(row)
    state.latestPage('chat', page, true, true, 'group:chat', true, snapshot(through, page))
    expect(state.window('chat').map((message) => message.sequence)).toEqual([
      ...pageSequences,
      live.sequence,
    ])
  },
)

it('an opening page replays buffered live messages above its snapshot', () => {
  const state = openingState()
  state.receive('chat', [row('1')], true, false)
  state.receive('chat', [row('3')], true, false)
  const page = ['1', '2'].map(row)
  state.latestPage('chat', page, true, true, 'group:chat', true, snapshot('2', page))
  expect(state.window('chat').map((message) => message.sequence)).toEqual(['1', '2', '3'])
})

it('an opening page keeps buffered messages that still follow a gap', () => {
  const state = openingState()
  state.receive('chat', [row('1')], true, false)
  state.receive('chat', [row('5')], true, false)
  const page = ['1', '2'].map(row)
  state.latestPage('chat', page, true, true, 'group:chat', true, snapshot('2', page))
  expect(state.window('chat').map((message) => message.sequence)).toEqual(['1', '2'])
  expect(state.hasHistoryGap('chat')).toBe(true)
})

it('an opening replay updates the pinned window, applies through the replay and keeps the window bound', () => {
  const state = openingState()
  state.receive('chat', [row('1')], true, false)
  state.receive('chat', [row('4')], true, false)
  const page = ['1', '3'].map(row)
  state.latestPage('chat', page, true, true, 'group:chat', true, snapshot('3', page))
  expect(state.window('chat').map((message) => message.sequence)).toEqual(['1', '3', '4'])
  expect(state.baseline('chat')).toBe('4')
  expect(state.returnToPinned('chat')).toBe(true)
  expect(state.window('chat').map((message) => message.sequence)).toEqual(['1', '3', '4'])

  const busy = openingState()
  busy.receive('chat', [row('1')], true, false)
  const buffered = Array.from({ length: 300 }, (_, index) => row(String(index + 3)))
  busy.receive('chat', buffered, true, false)
  const opening = ['1', '2'].map(row)
  busy.latestPage('chat', opening, true, true, 'group:chat', true, snapshot('2', opening))
  expect(busy.window('chat').length).toBeLessThanOrEqual(200)
  expect(busy.window('chat').at(-1)?.sequence).toBe('302')
  expect(busy.baseline('chat')).toBe('302')
  expect(busy.pageCursor('chat', 'older')).toBe(busy.window('chat')[0].sequence)
  expect(busy.availability('chat').hasOlderMessages).toBe(true)
})

it('a recovered gap drains messages kept buffered behind it', () => {
  const state = openingState()
  state.receive('chat', [row('1')], true, false)
  state.receive('chat', [row('5')], true, false)
  const page = ['1', '2'].map(row)
  state.latestPage('chat', page, true, true, 'group:chat', true, snapshot('2', page))
  expect(state.hasHistoryGap('chat')).toBe(true)
  const recovered = ['3', '4', '5'].map(row)
  state.page('chat', recovered, 'newer', false, {
    ...snapshot('5', recovered),
    coverageAfterSequence: '2',
  })
  expect(state.baseline('chat')).toBe('5')
  expect(state.hasHistoryGap('chat')).toBe(false)
})

it('a sparse certified catch-up drains messages buffered behind the gap', () => {
  const state = openingState()
  state.receive('chat', [row('1')], true, false)
  state.receive('chat', [row('5')], true, false)
  const page = ['1', '2'].map(row)
  state.latestPage('chat', page, true, true, 'group:chat', true, snapshot('2', page))
  state.certify('chat', { ...snapshot('5', [row('3'), row('5')]), coverageAfterSequence: '2' })
  expect(state.baseline('chat')).toBe('5')
  expect(state.hasHistoryGap('chat')).toBe(false)
})

it('a superseded opening page leaves a detached window and its buffered messages for recovery', () => {
  const state = openingState()
  state.receive('chat', [row('1')], true, false)
  state.receive('chat', [row('4')], true, false)
  state.installAround('chat', [row('1')], {
    ...snapshot('1', [row('1')]),
    hasOlder: false,
    hasNewer: true,
  })
  const page = ['1', '2', '3'].map(row)
  state.latestPage('chat', page, false, true, 'group:chat', true, snapshot('3', page))
  expect(state.window('chat').map((message) => message.sequence)).toEqual(['1'])
  expect(state.isDetached('chat')).toBe(true)
  expect(BigInt(state.baseline('chat'))).toBeLessThan(4n)
  expect(state.retains('chat', 'm-4')).toBe(true)
  expect(state.hasHistoryGap('chat')).toBe(true)
})

it('a background latest refresh keeps buffered messages beyond its coverage', () => {
  const state = openingState()
  state.receive(
    'chat',
    Array.from({ length: 50 }, (_, index) => row(String(index + 1))),
    true,
    false,
  )
  state.receive('chat', [row('52')], true, false)
  expect(state.hasHistoryGap('chat')).toBe(true)
  const page = Array.from({ length: 10 }, (_, index) => row(String(index + 42)))
  state.latestPage('chat', page, false, false, 'group:chat', true, {
    ...snapshot('51', page),
    coverageAfterSequence: '41',
  })
  expect(state.hasHistoryGap('chat')).toBe(true)
})
