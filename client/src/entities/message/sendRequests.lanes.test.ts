import { afterEach, describe, expect, it, vi } from 'vitest'
import { SendRequests, type SendResult } from './sendRequests'
import {
  chatId,
  draftChatId,
  id,
  legacy,
  messageId,
  opened,
  pending,
  recipientId,
  resolvedChatId,
  setup,
} from './sendRequests.fixtures'

const otherChatId = id(20000)

function bodies(fixture: ReturnType<typeof setup>): string[] {
  return fixture.sent.map((send) => send.body)
}

function laneFixture(initial: Parameters<typeof setup>[0] = []) {
  vi.useFakeTimers()
  const fixture = setup(initial)
  fixture.adapters.now = Date.now
  return fixture
}

function saveSent(fixture: ReturnType<typeof setup>, body: string, savedChatId = chatId) {
  const send = fixture.sent.find((item) => item.body === body)!
  return fixture.requests.saved(send.requestId, savedChatId, id(30000 + fixture.sent.indexOf(send)))
}

afterEach(() => vi.useRealTimers())

describe('per-conversation send lanes', () => {
  it('lets a second chat send while the first waits for its SQL result', async () => {
    const fixture = laneFixture()
    fixture.requests.start(chatId, 'a1')
    fixture.requests.start(chatId, 'a2')
    fixture.requests.queued(id(1))
    fixture.requests.start(otherChatId, 'b1')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'b1'])
    saveSent(fixture, 'b1', otherChatId)
    fixture.requests.start(otherChatId, 'b2')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'b1', 'b2'])
    saveSent(fixture, 'a1')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'b1', 'b2', 'a2'])
  })

  it('applies results that arrive out of order across chats without releasing a held successor', async () => {
    const fixture = laneFixture()
    fixture.requests.start(chatId, 'a1')
    fixture.requests.start(chatId, 'a2')
    fixture.requests.start(otherChatId, 'b1')
    fixture.requests.start(otherChatId, 'b2')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'b1'])
    saveSent(fixture, 'b1', otherChatId)
    fixture.requests.queued(id(1))
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'b1', 'b2'])
    fixture.requests.rejected(id(4), 'NOT_A_MEMBER')
    fixture.requests.queued(id(4))
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies(fixture)).toEqual(['a1', 'b1', 'b2'])
    saveSent(fixture, 'a1')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'b1', 'b2', 'a2'])
    expect(fixture.requests.list().map((send) => send.status)).toEqual([
      'saved',
      'sending',
      'saved',
      'rejected',
    ])
  })

  it('keeps strict same-chat order through unknown publication, expiry and rejection', async () => {
    const fixture = laneFixture()
    for (const body of ['a1', 'a2', 'a3']) fixture.requests.start(chatId, body)
    fixture.requests.unknown(id(1))
    await vi.advanceTimersByTimeAsync(5000)
    expect(bodies(fixture)).toEqual(['a1'])
    fixture.requests.retryable(id(1), 'Could not queue this message. Try again.')
    await vi.advanceTimersByTimeAsync(120000)
    expect(bodies(fixture)).toEqual(['a1'])
    fixture.status.mockResolvedValue({ status: 'REJECTED', reason: 'BODY_TOO_LONG' })
    await fixture.requests.retry(id(1))
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'a2'])
    saveSent(fixture, 'a2')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'a2', 'a3'])
  })

  it('bounds unanswered sends to a small window and frees slots after the answer deadline', async () => {
    const fixture = laneFixture()
    for (let chat = 0; chat < 6; chat++) fixture.requests.start(id(40000 + chat), `chat-${chat}`)
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies(fixture)).toEqual(['chat-0', 'chat-1', 'chat-2', 'chat-3'])
    fixture.requests.queued(id(2))
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(10000)
    expect(bodies(fixture).slice(0, 6)).toEqual([
      'chat-0',
      'chat-1',
      'chat-2',
      'chat-3',
      'chat-4',
      'chat-5',
    ])
  })

  it('rotates between chats so a busy chat cannot starve a quiet one', async () => {
    const fixture = laneFixture()
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      fixture.requests.saved(send.requestId, send.chatId, messageId)
    }
    for (let index = 0; index < 5; index++) fixture.requests.start(chatId, `busy-${index}`)
    fixture.requests.start(otherChatId, 'quiet')
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies(fixture).indexOf('quiet')).toBe(1)
    expect(bodies(fixture).filter((body) => body.startsWith('busy'))).toEqual([
      'busy-0',
      'busy-1',
      'busy-2',
      'busy-3',
      'busy-4',
    ])
  })

  it('backs off a rate-limited chat without delaying other chats', async () => {
    const fixture = laneFixture()
    fixture.requests.start(chatId, 'limited')
    fixture.requests.transient(id(1))
    fixture.requests.start(otherChatId, 'free')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['limited', 'free'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(bodies(fixture)).toEqual(['limited', 'free', 'limited'])
    expect(new Set(fixture.sent.map((send) => send.requestId)).size).toBe(2)
  })

  it('checks status after reconnect before resending an unqueued head with its original payload', async () => {
    const fixture = laneFixture()
    fixture.requests.start(chatId, 'a1', messageId)
    fixture.requests.start(chatId, 'a2')
    const original = fixture.sent[0]
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.requests.start(otherChatId, 'b1')
    await vi.advanceTimersByTimeAsync(20000)
    expect(bodies(fixture)).toEqual(['a1'])
    let answer!: (value: { requestId: string; result: SendResult }[]) => void
    fixture.statuses.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    fixture.connect()
    const reconciling = fixture.requests.reconcile(true)
    expect(bodies(fixture)).toEqual(['a1', 'b1'])
    expect(fixture.statuses).toHaveBeenCalledWith([id(1), id(2), id(3)])
    answer([id(1), id(2), id(3)].map((requestId) => ({ requestId, result: { status: 'UNKNOWN' } })))
    await reconciling
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.sent.slice(2)).toEqual([original])
    expect(fixture.requests.list().map((send) => send.status)).toEqual([
      'sending',
      'sending',
      'sending',
    ])
    saveSent(fixture, 'a1')
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture).at(-1)).toBe('a2')
  })

  it('rechecks status when the socket reconnects during a status poll', async () => {
    const fixture = laneFixture([pending(id(1)), pending(id(2))])
    let answer!: (value: { requestId: string; result: SendResult }[]) => void
    fixture.statuses.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const polling = fixture.requests.reconcile(true)
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.connect()
    expect(await fixture.requests.reconcile(true)).toEqual([])
    fixture.statuses.mockImplementationOnce(async (requestIds) =>
      requestIds.map((requestId) => ({
        requestId,
        result:
          requestId === id(1)
            ? { status: 'SAVED' as const, chatId, messageId, sequence: '2' }
            : { status: 'UNKNOWN' as const },
      })),
    )
    answer([id(1), id(2)].map((requestId) => ({ requestId, result: { status: 'UNKNOWN' } })))
    await polling
    await vi.advanceTimersByTimeAsync(100)
    expect(fixture.statuses).toHaveBeenCalledTimes(2)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(2)])
  })

  it('resolves a reconnected head from SQL instead of resending it', async () => {
    const fixture = laneFixture()
    fixture.requests.start(chatId, 'a1')
    fixture.requests.start(chatId, 'a2')
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.connect()
    fixture.statuses.mockImplementationOnce(async (requestIds) =>
      requestIds.map((requestId) => ({
        requestId,
        result:
          requestId === id(1)
            ? { status: 'SAVED' as const, chatId, messageId, sequence: '4' }
            : { status: 'UNKNOWN' as const },
      })),
    )
    expect(await fixture.requests.reconcile(true)).toEqual([{ chatId }])
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'a2'])
  })

  it('reloads stored lanes and sends each chat head once after verification', async () => {
    const fixture = laneFixture([
      pending(id(1), 'retryable'),
      pending(id(2)),
      pending(id(3), 'retryable', otherChatId),
      pending(id(4), 'sending', otherChatId),
    ])
    expect(fixture.requests.list()).toHaveLength(4)
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1), id(3)])
  })

  it('orders a direct draft and its chat in one peer lane without changing wire targets', async () => {
    const fixture = laneFixture()
    fixture.requests.start(draftChatId, 'd1')
    fixture.requests.start(draftChatId, 'd2')
    fixture.requests.start(resolvedChatId, 'c3', undefined, undefined, recipientId)
    fixture.requests.start(otherChatId, 'g1')
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies(fixture)).toEqual(['d1', 'g1'])
    expect(saveSent(fixture, 'd1', resolvedChatId)).toEqual({
      chatId: resolvedChatId,
      draftChatId,
    })
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['d1', 'g1', 'd2'])
    expect(fixture.sent[2]).toEqual(expect.objectContaining({ chatId: draftChatId, recipientId }))
    expect(fixture.sent[2]).toMatchObject({ lane: `direct:${recipientId}` })
    const reloaded = opened(new SendRequests('relay.user.device', fixture.adapters))
    expect(reloaded.list().find((send) => send.body === 'c3')).toMatchObject({
      chatId: resolvedChatId,
      lane: `direct:${recipientId}`,
    })
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      reloaded.saved(send.requestId, resolvedChatId, messageId)
    }
    await reloaded.reconcile(true)
    await vi.advanceTimersByTimeAsync(1000)
    const resent = bodies(fixture).slice(3)
    expect([...resent].sort()).toEqual(['c3', 'd2', 'g1'])
    expect(resent.indexOf('d2')).toBeLessThan(resent.indexOf('c3'))
  })

  it('sends stored requests without a lane in their stored order before any newer request', async () => {
    const fixture = laneFixture([
      { ...legacy(id(100), 'retryable', draftChatId), recipientId },
      { ...legacy(id(99), 'sending', resolvedChatId), createdAt: '2026-09-28T09:00:00Z' },
      legacy(id(102), 'sending', otherChatId),
    ])
    await fixture.requests.reconcile(true)
    fixture.requests.start(draftChatId, 'd1')
    fixture.requests.start(resolvedChatId, 'c1', undefined, undefined, recipientId)
    fixture.requests.start(chatId, 'g1')
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(100)])
    const reloaded = opened(new SendRequests('relay.user.device', fixture.adapters))
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      reloaded.saved(send.requestId, send.chatId, messageId)
    }
    await reloaded.reconcile(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.slice(1, 4).map((send) => send.requestId)).toEqual([
      id(100),
      id(99),
      id(102),
    ])
    expect(bodies(fixture).slice(4).sort()).toEqual(['c1', 'd1', 'g1'])
    expect(bodies(fixture).indexOf('d1')).toBeLessThan(bodies(fixture).indexOf('c1'))
    expect(fixture.sent[1]).not.toHaveProperty('lane')
  })

  it('treats each stored request without a lane as a barrier at its stored position', async () => {
    const fixture = laneFixture([
      pending(id(100), 'sending', resolvedChatId),
      { ...legacy(id(101), 'sending', draftChatId), recipientId },
      pending(id(102), 'sending', otherChatId),
    ])
    fixture.adapters.send = (send) => fixture.sent.push(send)
    await fixture.requests.reconcile(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(100)])
    fixture.requests.saved(id(100), resolvedChatId, messageId)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(100), id(101)])
    fixture.requests.saved(id(101), resolvedChatId, messageId)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(100), id(101), id(102)])
  })

  it('reuses the lane of earlier sends to a chat whose peer is not known at send time', async () => {
    const fixture = laneFixture()
    fixture.requests.start(resolvedChatId, 'c1', undefined, undefined, recipientId)
    fixture.requests.start(resolvedChatId, 'f2')
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies(fixture)).toEqual(['c1'])
    expect(fixture.requests.list()[1].lane).toBe(`direct:${recipientId}`)
  })

  it('moves earlier chat sends into the peer lane once a send names the peer', async () => {
    const fixture = laneFixture()
    fixture.requests.start(resolvedChatId, 'f1')
    fixture.requests.start(resolvedChatId, 'c2', undefined, undefined, recipientId)
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies(fixture)).toEqual(['f1'])
    expect(fixture.requests.list().map((send) => send.lane)).toEqual([
      `direct:${recipientId}`,
      `direct:${recipientId}`,
    ])
    saveSent(fixture, 'f1', resolvedChatId)
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['f1', 'c2'])
  })

  it('spaces dispatches across chats by the pacing gap', async () => {
    const fixture = laneFixture()
    fixture.requests.start(chatId, 'a1')
    fixture.requests.start(otherChatId, 'b1')
    await vi.advanceTimersByTimeAsync(74)
    expect(bodies(fixture)).toEqual(['a1'])
    await vi.advanceTimersByTimeAsync(1)
    expect(bodies(fixture)).toEqual(['a1', 'b1'])
  })

  it('holds a draft successor behind an already sent chat head for the same peer', async () => {
    const fixture = laneFixture()
    fixture.requests.start(resolvedChatId, 'c1', undefined, undefined, recipientId)
    fixture.requests.start(draftChatId, 'd2')
    await vi.advanceTimersByTimeAsync(75)
    fixture.requests.retryable(id(1), 'Could not queue this message. Try again.')
    await vi.advanceTimersByTimeAsync(5000)
    expect(bodies(fixture)).toEqual(['c1'])
    await fixture.requests.retry(id(1))
    saveSent(fixture, 'c1', resolvedChatId)
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['c1', 'c1', 'd2'])
  })

  it('removes a direct chat with its peer drafts and keeps other chats moving', async () => {
    const fixture = laneFixture()
    fixture.requests.start(draftChatId, 'd1')
    fixture.requests.start(draftChatId, 'd2')
    fixture.requests.start(resolvedChatId, 'c3', undefined, undefined, recipientId)
    fixture.requests.forget(resolvedChatId, recipientId)
    fixture.requests.start(otherChatId, 'b1')
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies(fixture)).toEqual(['d1', 'b1'])
    expect(fixture.requests.list().map((send) => send.body)).toEqual(['b1'])
    expect(fixture.requests.saved(id(2), resolvedChatId, messageId)).toBeUndefined()
  })

  it('services a reconnect that arrives while a failing status poll is in flight', async () => {
    const fixture = laneFixture()
    fixture.requests.start(chatId, 'a1')
    await fixture.requests.reconcile(true)
    let fail!: (reason: Error) => void
    fixture.statuses.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject
        }),
    )
    const polling = fixture.requests.reconcile()
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.connect()
    expect(await fixture.requests.reconcile(true)).toEqual([])
    fail(new Error('status unavailable'))
    await polling
    await vi.advanceTimersByTimeAsync(75)
    expect(bodies(fixture)).toEqual(['a1', 'a1'])
  })

  it('ignores a manual retry status from before a reconnect', async () => {
    const fixture = laneFixture([pending(id(1), 'retryable')])
    let manual!: (value: SendResult) => void
    fixture.status.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          manual = resolve
        }),
    )
    let batch!: (value: { requestId: string; result: SendResult }[]) => void
    fixture.statuses.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          batch = resolve
        }),
    )
    const retrying = fixture.requests.retry(id(1))
    fixture.disconnect()
    fixture.requests.disconnected()
    fixture.connect()
    const reconciling = fixture.requests.reconcile(true)
    manual({ status: 'UNKNOWN' })
    expect(await retrying).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent).toEqual([])
    batch([{ requestId: id(1), result: { status: 'SAVED', chatId, messageId, sequence: '5' } }])
    await reconciling
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent).toEqual([])
    expect(fixture.requests.list()[0].status).toBe('saved')
  })

  it('keeps the confirmation bound when uncertain publication alternates with transient errors', async () => {
    const fixture = laneFixture()
    fixture.adapters.send = (send) => {
      fixture.sent.push(send)
      if (fixture.sent.length % 2) fixture.requests.unknown(send.requestId)
      else fixture.requests.transient(send.requestId)
    }
    fixture.requests.start(chatId, 'a1')
    fixture.requests.start(chatId, 'a2')
    await vi.advanceTimersByTimeAsync(120000)
    expect(fixture.requests.list().map((send) => send.status)).toEqual(['retryable', 'sending'])
    expect(bodies(fixture).every((body) => body === 'a1')).toBe(true)
    expect(fixture.sent.length).toBeLessThanOrEqual(8)
  })

  it('ignores a manual retry whose status check loses to a reconnect resend', async () => {
    const fixture = laneFixture([pending(id(1), 'retryable'), pending(id(2))])
    let answer!: (value: SendResult) => void
    fixture.status.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const retrying = fixture.requests.retry(id(1))
    await fixture.requests.reconcile(true)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1)])
    answer({ status: 'UNKNOWN' })
    expect(await retrying).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(1)])
  })

  it('reports a manual retry that finds the head already saved and releases its successor', async () => {
    const fixture = laneFixture([pending(id(1), 'retryable'), pending(id(2))])
    fixture.disconnect()
    await fixture.requests.reconcile()
    fixture.connect()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent).toEqual([])
    fixture.status.mockResolvedValueOnce({ status: 'SAVED', chatId, messageId, sequence: '3' })
    expect(await fixture.requests.retry(id(1))).toEqual({ chatId })
    await vi.advanceTimersByTimeAsync(75)
    expect(fixture.sent.map((send) => send.requestId)).toEqual([id(2)])
  })

  it('does not resend a manual retry for a chat removed during its status check', async () => {
    const fixture = laneFixture([pending(id(1), 'retryable')])
    let answer!: (value: SendResult) => void
    fixture.status.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const retrying = fixture.requests.retry(id(1))
    fixture.requests.forget(chatId)
    answer({ status: 'UNKNOWN' })
    expect(await retrying).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fixture.sent).toEqual([])
  })
})
