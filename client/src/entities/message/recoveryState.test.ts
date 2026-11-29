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
