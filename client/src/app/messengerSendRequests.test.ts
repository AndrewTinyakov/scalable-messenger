import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { id } from '../entities/message/sendRequests.fixtures'
import { SEND_BATCH_PROTOCOL } from '../shared/api/socket'
import { createMessengerSendRequests } from './messengerSendRequests'

const chatId = id(10000)
const peerId = id(10001)
const sourceChatId = id(10002)
const sourceMessageId = id(10003)
const replyTarget = id(10004)

function setup(protocol: string) {
  const sent: Record<string, unknown>[] = []
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    protocol,
    send: (data: string) => sent.push(JSON.parse(data)),
    close: vi.fn(),
  }
  const values = new Map<string, string>()
  vi.stubGlobal('WebSocket', { OPEN: 1 })
  vi.stubGlobal('navigator', {})
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size
    },
  })
  const socketRef = { current: socket as unknown as WebSocket }
  const requests = createMessengerSendRequests(
    'relay.user.device',
    { sendStatuses: vi.fn(async () => []), sendStatus: vi.fn() } as never,
    socketRef,
    vi.fn(),
    vi.fn(),
  )
  requests.open()
  return { requests, sent }
}

async function settleFirst(fixture: ReturnType<typeof setup>) {
  const first = fixture.requests.list()[0]
  fixture.requests.queued(first.requestId)
  fixture.requests.saved(first.requestId, chatId, id(20000))
  await vi.advanceTimersByTimeAsync(75)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('send frames', () => {
  it('sends queued items behind the first as one send_batch frame that keeps each item identity and metadata', async () => {
    const fixture = setup(SEND_BATCH_PROTOCOL)
    fixture.requests.start(chatId, 'first')
    fixture.requests.start(chatId, 'second')
    fixture.requests.start(chatId, 'reply', replyTarget)
    fixture.requests.start(chatId, 'forward', undefined, {
      chatId: sourceChatId,
      messageId: sourceMessageId,
      authorId: peerId,
    })
    expect(fixture.sent).toHaveLength(1)
    expect(fixture.sent[0]).toMatchObject({ type: 'send', chatId, body: 'first' })
    await settleFirst(fixture)
    expect(fixture.sent).toHaveLength(2)
    const [, envelope] = fixture.sent
    expect(envelope).toMatchObject({ type: 'send_batch', version: 1, chatId })
    expect(envelope).not.toHaveProperty('recipientId')
    const items = envelope.items as Record<string, unknown>[]
    const ids = fixture.requests.list().map((send) => send.requestId)
    expect(items).toEqual([
      { requestId: ids[1], body: 'second' },
      { requestId: ids[2], body: 'reply', replyToMessageId: replyTarget },
      {
        requestId: ids[3],
        body: 'forward',
        forwardFromChatId: sourceChatId,
        forwardFromMessageId: sourceMessageId,
      },
    ])
  })

  it('addresses a direct draft envelope to the recipient', async () => {
    const fixture = setup(SEND_BATCH_PROTOCOL)
    for (const body of ['one', 'two', 'three']) fixture.requests.start(`draft:${peerId}`, body)
    await settleFirst(fixture)
    expect(fixture.sent[1]).toMatchObject({ type: 'send_batch', recipientId: peerId })
    expect(fixture.sent[1]).not.toHaveProperty('chatId')
    expect((fixture.sent[1].items as unknown[]).length).toBe(2)
  })

  it('keeps one send frame per message when the gateway did not select the envelope capability', async () => {
    const fixture = setup('messenger')
    for (const body of ['one', 'two', 'three']) fixture.requests.start(chatId, body)
    await settleFirst(fixture)
    expect(fixture.sent.map((frame) => frame.type)).toEqual(['send', 'send'])
  })

  it('opens with storage that refuses enumeration', () => {
    vi.stubGlobal('WebSocket', { OPEN: 1 })
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError')
      },
      setItem: () => {
        throw new DOMException('denied', 'SecurityError')
      },
      removeItem: () => {},
      key: () => null,
      get length(): number {
        throw new DOMException('denied', 'SecurityError')
      },
    })
    const persistence = vi.fn()
    const requests = createMessengerSendRequests(
      'relay.user.device',
      { sendStatuses: vi.fn(async () => []), sendStatus: vi.fn() } as never,
      { current: null },
      vi.fn(),
      persistence,
    )
    expect(() => requests.open()).not.toThrow()
    expect(requests.start(chatId, 'kept in memory').ok).toBe(true)
    expect(persistence).toHaveBeenCalledWith('memory')
  })
})
