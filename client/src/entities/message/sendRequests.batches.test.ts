import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SendResult } from './sendRequests'
import {
  chatId,
  draftChatId,
  id,
  legacy,
  recipientId,
  resolvedChatId,
  setup,
} from './sendRequests.fixtures'

function batchFixture(initial: Parameters<typeof setup>[0] = []) {
  vi.useFakeTimers()
  const fixture = setup(initial, { batching: true })
  fixture.adapters.now = Date.now
  return fixture
}

function settle(fixture: ReturnType<typeof setup>, ...bodies: string[]) {
  for (const body of bodies) {
    const send = fixture.sent.find((item) => item.body === body)!
    fixture.requests.queued(send.requestId)
    fixture.requests.saved(send.requestId, chatId, id(40000 + fixture.sent.indexOf(send)))
  }
}

async function burst(fixture: ReturnType<typeof setup>, count: number, prefix = 'm') {
  for (let index = 1; index <= count; index++) fixture.requests.start(chatId, `${prefix}${index}`)
  await vi.advanceTimersByTimeAsync(75)
}

afterEach(() => vi.useRealTimers())

describe('ordered same-chat send envelopes', () => {
  it('sends the first message alone and everything that queued behind it as one ordered envelope', async () => {
    const fixture = batchFixture()
    await burst(fixture, 4)
    expect(fixture.frames).toEqual([['m1']])
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3', 'm4']])
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1), id(2), id(3), id(4)])
  })

  it('falls back to one send per lane step when the connection did not negotiate envelopes', async () => {
    const fixture = batchFixture()
    fixture.negotiateBatching(false)
    await burst(fixture, 3)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    settle(fixture, 'm2')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['m1'], ['m2'], ['m3']])
  })

  it('bounds an envelope by item count and keeps the rest in order behind it', async () => {
    const fixture = batchFixture()
    await burst(fixture, 21)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames.map((frame) => frame.length)).toEqual([1, 8])
    settle(fixture, ...fixture.frames[1])
    await vi.advanceTimersByTimeAsync(75)
    settle(fixture, ...fixture.frames[2])
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames.map((frame) => frame.length)).toEqual([1, 8, 8, 4])
    expect(fixture.frames.flat()).toEqual(Array.from({ length: 21 }, (_, index) => `m${index + 1}`))
  })

  it('bounds an envelope by encoded size so it always fits one socket frame', async () => {
    const fixture = batchFixture()
    fixture.requests.start(chatId, 'first')
    const large = '€'.repeat(3000)
    for (let index = 0; index < 6; index++) fixture.requests.start(chatId, `${index}${large}`)
    await vi.advanceTimersByTimeAsync(75)
    settle(fixture, 'first')
    await vi.advanceTimersByTimeAsync(75)
    const sizes = fixture.frames.map((frame) => frame.length)
    expect(sizes[0]).toBe(1)
    expect(sizes[1]).toBeGreaterThan(1)
    expect(sizes[1]).toBeLessThan(6)
    const bytes = new TextEncoder().encode(JSON.stringify(fixture.frames[1])).length
    expect(bytes).toBeLessThan(24000)
  })

  it('releases the lane only after every item in the envelope has its own terminal outcome', async () => {
    const fixture = batchFixture()
    await burst(fixture, 4)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    fixture.requests.start(chatId, 'late')
    fixture.requests.queued(id(2))
    fixture.requests.queued(id(3))
    fixture.requests.queued(id(4))
    fixture.requests.saved(id(2), chatId, id(40002), '2')
    fixture.requests.rejected(id(3), 'EMPTY_BODY')
    await vi.advanceTimersByTimeAsync(2000)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3', 'm4']])
    fixture.requests.saved(id(4), chatId, id(40004), '3')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3', 'm4'], ['late']])
    expect(fixture.requests.list().map((send) => [send.body, send.status])).toEqual([
      ['m1', 'saved'],
      ['m2', 'saved'],
      ['m3', 'rejected'],
      ['m4', 'saved'],
      ['late', 'sending'],
    ])
    expect(fixture.requests.list().find((send) => send.body === 'm3')?.reason).toBe('EMPTY_BODY')
  })

  it('resends only the unresolved suffix, in order and under the original request IDs, after a lost response', async () => {
    const fixture = batchFixture()
    await burst(fixture, 4)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames[1]).toEqual(['m2', 'm3', 'm4'])
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.connect()
    fixture.statuses.mockImplementation(async (requestIds: string[]) =>
      requestIds.map((requestId) => ({
        requestId,
        result:
          requestId === id(2)
            ? ({
                status: 'SAVED',
                chatId,
                messageId: id(50002),
                sequence: '2',
              } satisfies SendResult)
            : ({ status: 'UNKNOWN' } satisfies SendResult),
      })),
    )
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3', 'm4'], ['m3', 'm4']])
    expect(fixture.sent.slice(-2).map((send) => send.requestId)).toEqual([id(3), id(4)])
  })

  it('resends a fully lost envelope whole when no item has a result yet', async () => {
    const fixture = batchFixture()
    await burst(fixture, 3)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.connect()
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3'], ['m2', 'm3']])
  })

  it('resends one item at a time when the reconnected gateway cannot take envelopes', async () => {
    const fixture = batchFixture()
    await burst(fixture, 4)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.connect()
    fixture.negotiateBatching(false)
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3', 'm4'], ['m2']])
    settle(fixture, 'm2')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames.at(-1)).toEqual(['m3'])
  })

  it('backs a whole envelope off after a publish failure and then resends it together', async () => {
    const fixture = batchFixture()
    await burst(fixture, 3)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    for (const requestId of [id(2), id(3)]) fixture.requests.transient(requestId)
    await vi.advanceTimersByTimeAsync(100)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3']])
    await vi.advanceTimersByTimeAsync(1300)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3'], ['m2', 'm3']])
  })

  it('treats an invalid envelope answer as a retryable stop that holds later messages', async () => {
    const fixture = batchFixture()
    await burst(fixture, 3)
    settle(fixture, 'm1')
    await vi.advanceTimersByTimeAsync(75)
    fixture.requests.retryable(id(2), 'The server rejected this message. Try again.')
    fixture.requests.retryable(id(3), 'The server rejected this message. Try again.')
    fixture.requests.start(chatId, 'after')
    await vi.advanceTimersByTimeAsync(5000)
    expect(fixture.frames).toEqual([['m1'], ['m2', 'm3']])
    expect(fixture.requests.list().map((send) => send.status)).toEqual([
      'saved',
      'retryable',
      'retryable',
      'sending',
    ])
  })

  it('never mixes a direct draft and the chat it creates in one envelope', async () => {
    const fixture = batchFixture()
    fixture.requests.start(draftChatId, 'd1')
    fixture.requests.start(draftChatId, 'd2')
    fixture.requests.start(draftChatId, 'd3')
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['d1']])
    fixture.requests.queued(id(1))
    fixture.requests.saved(id(1), resolvedChatId, id(60001))
    await vi.advanceTimersByTimeAsync(75)
    fixture.requests.start(resolvedChatId, 'c1', undefined, undefined, recipientId)
    expect(fixture.frames).toEqual([['d1'], ['d2', 'd3']])
    expect(fixture.sent.slice(1).map((send) => send.recipientId)).toEqual([
      recipientId,
      recipientId,
    ])
    for (const requestId of [id(2), id(3)])
      fixture.requests.saved(requestId, resolvedChatId, id(60000 + Number(requestId)))
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['d1'], ['d2', 'd3'], ['c1']])
    expect(fixture.sent.at(-1)?.recipientId).toBeUndefined()
  })

  it('keeps sends stored by builds without lanes strictly one at a time', async () => {
    const fixture = batchFixture([legacy(id(1)), legacy(id(2)), legacy(id(3))])
    fixture.requests.reconcile()
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.frames).toEqual([['Hello']])
  })

  it('drops queued items of a removed chat before they join an envelope', async () => {
    const fixture = batchFixture()
    for (let index = 1; index <= 4; index++) fixture.requests.start(chatId, `m${index}`)
    settle(fixture, 'm1')
    fixture.requests.forget(chatId)
    await vi.advanceTimersByTimeAsync(2000)
    expect(fixture.frames).toEqual([['m1']])
    expect(fixture.requests.list()).toEqual([])
  })

  it('keeps items of different conversations in separate envelopes', async () => {
    const other = id(70000)
    const fixture = batchFixture()
    fixture.requests.start(chatId, 'a1')
    fixture.requests.start(other, 'b1')
    fixture.requests.start(chatId, 'a2')
    fixture.requests.start(chatId, 'a3')
    fixture.requests.start(other, 'b2')
    fixture.requests.start(other, 'b3')
    await vi.advanceTimersByTimeAsync(300)
    settle(fixture, 'a1')
    await vi.advanceTimersByTimeAsync(300)
    expect(fixture.frames.map((frame) => frame.join(','))).toEqual(['a1', 'b1,b2,b3', 'a2,a3'])
  })
})
