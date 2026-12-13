import { isNetworkOnline, subscribeNetwork } from '../lib/network'
import { reconnectDelay, timerDelay } from '../lib/retry'
import { ApiError, earliestRetryAt } from './http'
import {
  COMMAND_ERRORS_OFFER,
  decodeSocketEvent,
  SEND_BATCH_PROTOCOL,
  type SocketEvent,
} from './socket'

export type ConnectionState = 'connecting' | 'connected' | 'offline'

export interface SocketConnectionOptions {
  url: string
  ticket(signal: AbortSignal): Promise<{ token: string; expiresAt: number }>
  onRetryScheduled?(nextRetryAt: number | null): void
  onState(state: ConnectionState): void
  onOpen(socket: WebSocket): void
  onEvent(event: SocketEvent, socket: WebSocket): void
  onClose(): void
  onSessionRevoked(): void
  settleDelay?(): number
  random?(): number
}

export type SocketConnection = (() => void) & { retryNow(): void }

type ConnectCause = 'scheduledRetry' | 'immediate'

type ConnectionLifecycle =
  | { phase: 'idle' | 'offline' | 'revoked' | 'disposed' }
  | { phase: 'ticket'; cause: ConnectCause; controller: AbortController }
  | { phase: 'waiting'; timer: ReturnType<typeof setTimeout> }
  | {
      phase: 'handshake'
      cause: ConnectCause
      socket: WebSocket
      timer: ReturnType<typeof setTimeout>
    }
  | {
      phase: 'settling'
      socket: WebSocket
      timer: ReturnType<typeof setTimeout>
      frames: SocketEvent[]
    }
  | { phase: 'connected'; socket: WebSocket; timer: ReturnType<typeof setTimeout> }

export function connectSocket(options: SocketConnectionOptions): SocketConnection {
  let lifecycle: ConnectionLifecycle = { phase: 'idle' }
  let ticket: { token: string; expiresAt: number } | null = null
  let attempts = 0
  let ticketRetryAt = 0

  function transition(next: ConnectionLifecycle): void {
    if ('timer' in lifecycle) clearTimeout(lifecycle.timer)
    if (lifecycle.phase === 'waiting') options.onRetryScheduled?.(null)
    lifecycle = next
  }

  function revokeSession(): void {
    transition({ phase: 'revoked' })
    options.onSessionRevoked()
  }

  function retry(): void {
    if (
      lifecycle.phase === 'disposed' ||
      lifecycle.phase === 'revoked' ||
      lifecycle.phase === 'waiting' ||
      !isNetworkOnline()
    )
      return
    options.onState('offline')
    const delay = Math.max(reconnectDelay(++attempts, options.random), ticketRetryAt - Date.now())
    options.onRetryScheduled?.(Date.now() + delay)
    transition({
      phase: 'waiting',
      timer: setTimeout(() => {
        transition({ phase: 'idle' })
        if (Date.now() < ticketRetryAt) retry()
        else void connect('scheduledRetry')
      }, timerDelay(delay)),
    })
  }

  function connectNow(): void {
    transition({ phase: 'idle' })
    void connect('immediate')
  }

  async function connect(cause: ConnectCause): Promise<void> {
    if (!['idle', 'offline'].includes(lifecycle.phase) || !isNetworkOnline()) return
    const request: ConnectionLifecycle = {
      phase: 'ticket',
      cause,
      controller: new AbortController(),
    }
    transition(request)
    options.onState('connecting')
    try {
      const freshTicket =
        !ticket || ticket.expiresAt <= Date.now() / 1000 + 60
          ? await options.ticket(request.controller.signal)
          : ticket
      if (lifecycle !== request || !isNetworkOnline()) return
      ticketRetryAt = 0
      ticket = freshTicket
      const active = new WebSocket(options.url, [
        SEND_BATCH_PROTOCOL,
        'messenger',
        COMMAND_ERRORS_OFFER,
        `messenger-ticket.${ticket.token}`,
      ])
      const owned = () => 'socket' in lifecycle && lifecycle.socket === active
      const closed = (sessionRejected = false) => {
        if (!owned()) return
        const opened = lifecycle.phase !== 'handshake'
        transition({ phase: 'idle' })
        options.onClose()
        if (sessionRejected || !opened) ticket = null
        retry()
      }
      transition({
        phase: 'handshake',
        cause: request.cause,
        socket: active,
        timer: setTimeout(() => {
          closed()
          active.close()
        }, 15000),
      })
      const announce = (frames: SocketEvent[]) => {
        transition({
          phase: 'connected',
          socket: active,
          timer: setTimeout(() => {
            attempts = 0
          }, 30000),
        })
        options.onState('connected')
        options.onOpen(active)
        for (const frame of frames) if (owned()) options.onEvent(frame, active)
      }
      active.onopen = () => {
        if (!owned()) return
        const delay =
          lifecycle.phase === 'handshake' && lifecycle.cause === 'scheduledRetry'
            ? (options.settleDelay?.() ?? 0)
            : 0
        if (delay <= 0) {
          announce([])
          return
        }
        const frames: SocketEvent[] = []
        transition({
          phase: 'settling',
          socket: active,
          frames,
          timer: setTimeout(() => announce(frames), delay),
        })
      }
      active.onmessage = (event: MessageEvent<unknown>) => {
        if (!owned()) return
        const frame = decodeSocketEvent(event.data)
        if (!frame) return
        if (lifecycle.phase === 'settling') lifecycle.frames.push(frame)
        else options.onEvent(frame, active)
      }
      active.onclose = (event: CloseEvent) => {
        closed(event.code === 4003)
      }
      active.onerror = () => {
        if (owned()) active.close()
      }
    } catch (error) {
      if (lifecycle !== request) return
      if (error instanceof ApiError && error.status === 401) revokeSession()
      else {
        ticketRetryAt = earliestRetryAt(error)
        retry()
      }
    }
  }

  const unsubscribe = subscribeNetwork(() => {
    if (lifecycle.phase === 'disposed' || lifecycle.phase === 'revoked') return
    if (isNetworkOnline()) {
      if (lifecycle.phase !== 'idle' && lifecycle.phase !== 'offline') return
      if (ticketRetryAt > Date.now()) retry()
      else connectNow()
      return
    }
    if (lifecycle.phase === 'ticket') lifecycle.controller.abort()
    const previous = 'socket' in lifecycle ? lifecycle.socket : null
    transition({ phase: 'offline' })
    options.onRetryScheduled?.(null)
    previous?.close()
    if (previous) options.onClose()
    options.onState('offline')
  })
  if (isNetworkOnline()) void connect('immediate')
  else {
    transition({ phase: 'offline' })
    options.onState('offline')
  }
  const close = () => {
    if (lifecycle.phase === 'disposed') return
    if (lifecycle.phase === 'ticket') lifecycle.controller.abort()
    const previous = 'socket' in lifecycle ? lifecycle.socket : null
    transition({ phase: 'disposed' })
    unsubscribe()
    options.onRetryScheduled?.(null)
    previous?.close()
    options.onClose()
  }
  return Object.assign(close, {
    retryNow() {
      if (!['idle', 'offline', 'waiting'].includes(lifecycle.phase) || !isNetworkOnline()) return
      options.onRetryScheduled?.(null)
      connectNow()
    },
  })
}
