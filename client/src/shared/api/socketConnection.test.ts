import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './http'
import { connectSocket, type SocketConnectionOptions } from './socketConnection'

class TestSocket {
  onopen: (() => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  close = vi.fn()
}

function fixture(
  ticket = vi.fn(async () => ({ token: 'ticket', expiresAt: Date.now() / 1000 + 3600 })),
) {
  const sockets: TestSocket[] = []
  const protocols: string[][] = []
  vi.stubGlobal('WebSocket', function (_url: string, offered: string[]) {
    const socket = new TestSocket()
    sockets.push(socket)
    protocols.push(offered)
    return socket
  })
  const options: SocketConnectionOptions = {
    url: 'ws://localhost/ws',
    ticket,
    onState: vi.fn(),
    onOpen: vi.fn(),
    onEvent: vi.fn(),
    onClose: vi.fn(),
    onSessionRevoked: vi.fn(),
  }
  return { sockets, protocols, options, ticket, start: () => connectSocket(options) }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('socket connection lifecycle', () => {
  it('offers the send envelope capability beside the base protocol and the ticket', async () => {
    const test = fixture()
    test.start()
    await Promise.resolve()
    await Promise.resolve()
    expect(test.protocols).toEqual([
      [
        'messenger-send-batch.v1',
        'messenger',
        'messenger-command-errors.v1',
        'messenger-ticket.ticket',
      ],
    ])
  })

  it('publishes the retry deadline and cancels the scheduled wait for retryNow', async () => {
    vi.useFakeTimers()
    const test = fixture()
    test.options.random = () => 0.5
    test.options.onRetryScheduled = vi.fn()
    const close = test.start()
    await Promise.resolve()
    test.sockets[0].onclose?.({ code: 1006 })
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(Date.now() + 1000)
    close.retryNow()
    await Promise.resolve()
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(null)
    expect(test.sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(test.sockets).toHaveLength(2)
    test.sockets[1].onclose?.({ code: 1006 })
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(Date.now() + 2000)
    await vi.advanceTimersByTimeAsync(2000)
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(null)
    expect(test.sockets).toHaveLength(3)
    close()
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(null)
    close.retryNow()
    expect(test.sockets).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('spreads automatic reconnects from zero up to the full ceiling', async () => {
    vi.useFakeTimers()
    const test = fixture()
    let draw = 0
    test.options.random = () => draw
    test.options.onRetryScheduled = vi.fn()
    test.start()
    await Promise.resolve()
    test.sockets[0].onclose?.({ code: 1006 })
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(Date.now())
    await vi.advanceTimersByTimeAsync(0)
    expect(test.sockets).toHaveLength(2)
    draw = 0.999
    test.sockets[1].onclose?.({ code: 1006 })
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(Date.now() + 3996)
  })

  it('holds an automatic reconnect announcement for the settle delay and replays its frames', async () => {
    vi.useFakeTimers()
    const test = fixture()
    test.options.random = () => 0
    test.options.settleDelay = vi.fn(() => 400)
    test.start()
    await Promise.resolve()
    test.sockets[0].onopen?.()
    expect(test.options.settleDelay).not.toHaveBeenCalled()
    expect(test.options.onOpen).toHaveBeenCalledTimes(1)
    test.sockets[0].onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(0)
    test.sockets[1].onopen?.()
    const frame = { type: 'error', version: 1, code: 'DEPENDENCY_UNAVAILABLE' }
    test.sockets[1].onmessage?.({ data: JSON.stringify(frame) })
    expect(test.options.settleDelay).toHaveBeenCalledOnce()
    expect(test.options.onEvent).not.toHaveBeenCalled()
    expect(test.options.onOpen).toHaveBeenCalledTimes(1)
    expect(test.options.onState).toHaveBeenLastCalledWith('connecting')
    await vi.advanceTimersByTimeAsync(399)
    expect(test.options.onOpen).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(test.options.onState).toHaveBeenLastCalledWith('connected')
    expect(test.options.onOpen).toHaveBeenLastCalledWith(test.sockets[1])
    expect(test.options.onEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(frame),
      test.sockets[1],
    )
    expect(vi.mocked(test.options.onOpen).mock.invocationCallOrder[1]).toBeLessThan(
      vi.mocked(test.options.onEvent).mock.invocationCallOrder[0],
    )
  })

  it('announces a manual retry at once and keeps network-online reconnects immediate', async () => {
    vi.useFakeTimers()
    let online = true
    const network = Object.assign(new EventTarget(), {
      navigator: {
        get onLine() {
          return online
        },
      },
    })
    vi.stubGlobal('window', network)
    const test = fixture()
    test.options.random = () => 0.5
    test.options.settleDelay = vi.fn(() => 400)
    const close = test.start()
    await Promise.resolve()
    test.sockets[0].onclose?.({ code: 1006 })
    close.retryNow()
    await Promise.resolve()
    test.sockets[1].onopen?.()
    expect(test.options.onOpen).toHaveBeenLastCalledWith(test.sockets[1])
    online = false
    network.dispatchEvent(new Event('offline'))
    online = true
    network.dispatchEvent(new Event('online'))
    await Promise.resolve()
    expect(test.sockets).toHaveLength(3)
    test.sockets[2].onopen?.()
    expect(test.options.onOpen).toHaveBeenLastCalledWith(test.sockets[2])
    expect(test.options.settleDelay).not.toHaveBeenCalled()
  })

  it('ignores manual retries while connecting, connected, offline, or revoked', async () => {
    vi.useFakeTimers()
    let online = true
    const network = Object.assign(new EventTarget(), {
      navigator: {
        get onLine() {
          return online
        },
      },
    })
    vi.stubGlobal('window', network)
    const test = fixture()
    const close = test.start()
    close.retryNow()
    expect(test.ticket).toHaveBeenCalledOnce()
    await Promise.resolve()
    test.sockets[0].onopen?.()
    close.retryNow()
    expect(test.sockets).toHaveLength(1)
    online = false
    network.dispatchEvent(new Event('offline'))
    close.retryNow()
    expect(vi.getTimerCount()).toBe(0)
    online = true
    network.dispatchEvent(new Event('online'))
    close.retryNow()
    await Promise.resolve()
    expect(test.sockets).toHaveLength(2)
    test.ticket.mockRejectedValueOnce(new ApiError(401, 'Session revoked'))
    test.sockets[1].onopen?.()
    test.sockets[1].onclose?.({ code: 4003 })
    await vi.advanceTimersByTimeAsync(60000)
    expect(test.options.onSessionRevoked).toHaveBeenCalledOnce()
    close.retryNow()
    await vi.advanceTimersByTimeAsync(60000)
    expect(test.sockets).toHaveLength(2)
    close()
  })

  it('checks the HTTP session with a fresh ticket after a revoked socket and reconnects when it is still valid', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const test = fixture()
    const close = test.start()
    await Promise.resolve()
    test.sockets[0].onopen?.()
    test.sockets[0].onclose?.({ code: 4003 })
    await vi.advanceTimersByTimeAsync(500)
    expect(test.ticket).toHaveBeenCalledTimes(2)
    expect(test.sockets).toHaveLength(2)
    expect(test.options.onSessionRevoked).not.toHaveBeenCalled()
    close()
  })

  it('discards a cached ticket when the handshake fails before opening', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const test = fixture()
    const close = test.start()
    await Promise.resolve()
    test.sockets[0].onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(500)
    expect(test.ticket).toHaveBeenCalledTimes(2)
    test.sockets[1].onopen?.()
    test.sockets[1].onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(test.ticket).toHaveBeenCalledTimes(2)
    expect(test.sockets).toHaveLength(3)
    close()
  })

  it('does not reopen a revoked session when the network changes', async () => {
    vi.useFakeTimers()
    let online = true
    const network = Object.assign(new EventTarget(), {
      navigator: {
        get onLine() {
          return online
        },
      },
    })
    vi.stubGlobal('window', network)
    const test = fixture(vi.fn().mockRejectedValue(new ApiError(401, 'Session revoked')))
    const close = test.start()
    await Promise.resolve()
    expect(test.options.onSessionRevoked).toHaveBeenCalledOnce()
    online = false
    network.dispatchEvent(new Event('offline'))
    online = true
    network.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(test.ticket).toHaveBeenCalledOnce()
    expect(test.sockets).toHaveLength(0)
    close()
  })

  it('pauses offline without retrying and reconnects once when the network returns', async () => {
    vi.useFakeTimers()
    let online = true
    const network = Object.assign(new EventTarget(), {
      navigator: {
        get onLine() {
          return online
        },
      },
    })
    vi.stubGlobal('window', network)
    const test = fixture()
    const close = test.start()
    await Promise.resolve()
    const first = test.sockets[0]
    first.onopen?.()
    online = false
    network.dispatchEvent(new Event('offline'))
    expect(test.options.onState).toHaveBeenLastCalledWith('offline')
    expect(first.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60000)
    expect(test.sockets).toHaveLength(1)
    online = true
    network.dispatchEvent(new Event('online'))
    network.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(test.sockets).toHaveLength(2)
    test.sockets[1].onopen?.()
    expect(test.options.onState).toHaveBeenLastCalledWith('connected')
    first.onclose?.({ code: 4003 })
    expect(test.options.onSessionRevoked).not.toHaveBeenCalled()
    close()
    network.dispatchEvent(new Event('online'))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits for the network before requesting a ticket and ignores superseded ticket failures', async () => {
    vi.useFakeTimers()
    let online = false
    const network = Object.assign(new EventTarget(), {
      navigator: {
        get onLine() {
          return online
        },
      },
    })
    vi.stubGlobal('window', network)
    let reject!: (error: Error) => void
    const test = fixture(
      vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((_, fail) => {
              reject = fail
            }),
        )
        .mockResolvedValue({ token: 'fresh', expiresAt: Date.now() / 1000 + 3600 }),
    )
    const close = test.start()
    await vi.advanceTimersByTimeAsync(60000)
    expect(test.ticket).not.toHaveBeenCalled()
    online = true
    network.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(test.ticket).toHaveBeenCalledOnce()
    online = false
    network.dispatchEvent(new Event('offline'))
    online = true
    network.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(test.sockets).toHaveLength(1)
    reject(new ApiError(401, 'Old ticket request'))
    await Promise.resolve()
    expect(test.options.onSessionRevoked).not.toHaveBeenCalled()
    close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reconnects after a stalled handshake and ignores its late open event', async () => {
    vi.useFakeTimers()
    const test = fixture()
    const close = test.start()
    await Promise.resolve()
    const stalled = test.sockets[0]
    await vi.advanceTimersByTimeAsync(15000)
    expect(stalled.close).toHaveBeenCalledOnce()
    expect(test.options.onState).toHaveBeenLastCalledWith('offline')
    expect(test.options.onClose).toHaveBeenCalledOnce()
    stalled.onopen?.()
    expect(test.options.onOpen).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(test.sockets).toHaveLength(2)
    test.sockets[1].onopen?.()
    expect(test.options.onState).toHaveBeenLastCalledWith('connected')
    close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores an authentication failure after the owning session is disposed', async () => {
    let reject!: (error: Error) => void
    const test = fixture(
      vi.fn(
        () =>
          new Promise<never>((_, fail) => {
            reject = fail
          }),
      ),
    )
    const close = test.start()
    close()
    reject(new ApiError(401, 'Session expired'))
    await Promise.resolve()
    expect(test.options.onSessionRevoked).not.toHaveBeenCalled()
    expect(test.sockets).toEqual([])
  })

  it('ignores late callbacks from a socket that has been replaced', async () => {
    vi.useFakeTimers()
    const test = fixture()
    const close = test.start()
    await Promise.resolve()
    const first = test.sockets[0]
    first.onopen?.()
    const oldClose = first.onclose!
    const oldOpen = first.onopen!
    oldClose({ code: 1006 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(test.sockets).toHaveLength(2)
    test.sockets[1].onopen?.()
    const opens = vi.mocked(test.options.onOpen).mock.calls.length
    const closures = vi.mocked(test.options.onClose).mock.calls.length
    oldClose({ code: 4003 })
    oldOpen()
    expect(test.options.onSessionRevoked).not.toHaveBeenCalled()
    expect(test.options.onOpen).toHaveBeenCalledTimes(opens)
    expect(test.options.onClose).toHaveBeenCalledTimes(closures)
    close()
  })

  it('reports an invalid socket URL as offline and retries without an unhandled rejection', async () => {
    vi.useFakeTimers()
    const test = fixture()
    vi.stubGlobal('WebSocket', function () {
      throw new SyntaxError('Invalid URL')
    })
    const close = test.start()
    await Promise.resolve()
    expect(test.options.onState).toHaveBeenLastCalledWith('offline')
    await vi.advanceTimersByTimeAsync(60000)
    expect(test.options.onState).toHaveBeenLastCalledWith('offline')
    expect(test.options.onSessionRevoked).not.toHaveBeenCalled()
    close()
  })

  it('waits for the server retry time after a rate-limited ticket before fetching another', async () => {
    vi.useFakeTimers()
    const test = fixture()
    test.options.random = () => 0.5
    test.options.onRetryScheduled = vi.fn()
    test.ticket.mockRejectedValueOnce(new ApiError(429, 'Too many requests', 60000))
    const failedAt = Date.now()
    const close = test.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(test.options.onRetryScheduled).toHaveBeenLastCalledWith(failedAt + 60000)
    await vi.advanceTimersByTimeAsync(59999)
    expect(test.ticket).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(test.ticket).toHaveBeenCalledTimes(2)
    close()
  })

  it('keeps a network-online reconnect behind the server retry time of a rate-limited ticket', async () => {
    vi.useFakeTimers()
    let online = true
    const network = Object.assign(new EventTarget(), {
      navigator: {
        get onLine() {
          return online
        },
      },
    })
    vi.stubGlobal('window', network)
    const test = fixture()
    test.options.random = () => 0.5
    test.ticket.mockRejectedValueOnce(new ApiError(429, 'Too many requests', 60000))
    const failedAt = Date.now()
    const close = test.start()
    await vi.advanceTimersByTimeAsync(0)
    online = false
    network.dispatchEvent(new Event('offline'))
    await vi.advanceTimersByTimeAsync(10000)
    online = true
    network.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(failedAt + 59999 - Date.now())
    expect(test.ticket).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(test.ticket).toHaveBeenCalledTimes(2)
    close()
  })
})
