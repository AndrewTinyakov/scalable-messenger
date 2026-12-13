import { vi } from 'vitest'
import type { PendingSend } from './model'
import {
  SendRequests,
  type SendQueueLocks,
  type SendQueueRelease,
  type SendRequestAdapters,
  type SendResult,
} from './sendRequests'
import { SEND_SNAPSHOT_VERSION, type SendStorage } from './sendStorage'

export function id(index: number): string {
  return String(index).padStart(26, '0')
}
export const chatId = id(10000)
export const recipientId = id(10001)
export const resolvedChatId = id(10002)
export const messageId = id(10003)
export const draftChatId = `draft:${recipientId}`

export function opened(requests: SendRequests): SendRequests {
  requests.open()
  return requests
}

export const QUEUE_KEY = 'relay.user.device.pending.tab'

export function memoryStorage(values: Map<string, string>): SendStorage {
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value)
    },
    removeItem: (key) => {
      values.delete(key)
    },
    keys: () => [...values.keys()],
  }
}

export function storedSends(values: Map<string, string>, key = QUEUE_KEY): PendingSend[] {
  const value = values.get(key)
  return value ? JSON.parse(value).sends : []
}

export class TabLocks implements SendQueueLocks {
  private readonly held = new Set<string>()
  private readonly waiting = new Map<string, (() => void)[]>()

  claim(name: string, wait: boolean, signal: AbortSignal): Promise<SendQueueRelease | null> {
    if (!this.held.has(name)) return Promise.resolve(this.grant(name))
    if (!wait) return Promise.resolve(null)
    return new Promise((resolve) => {
      const queue = this.waiting.get(name) ?? []
      const waiter = () => resolve(this.grant(name))
      queue.push(waiter)
      this.waiting.set(name, queue)
      signal.addEventListener('abort', () => {
        const index = queue.indexOf(waiter)
        if (index >= 0) queue.splice(index, 1)
        resolve(null)
      })
    })
  }

  isHeld(name: string): boolean {
    return this.held.has(name)
  }

  private grant(name: string): SendQueueRelease {
    this.held.add(name)
    let released = false
    return () => {
      if (released) return
      released = true
      this.held.delete(name)
      this.waiting.get(name)?.shift()?.()
    }
  }
}

export function setup(initial: PendingSend[] = [], options: { batching?: boolean } = {}) {
  const values = new Map<string, string>([
    [QUEUE_KEY, JSON.stringify({ version: SEND_SNAPSHOT_VERSION, sends: initial })],
  ])
  const sent: PendingSend[] = []
  const frames: string[][] = []
  const changes: PendingSend[][] = []
  const statuses = vi.fn(
    async (requestIds: string[]): Promise<{ requestId: string; result: SendResult }[]> =>
      requestIds.map((requestId) => ({ requestId, result: { status: 'UNKNOWN' } })),
  )
  const status = vi.fn(async (): Promise<SendResult> => ({ status: 'UNKNOWN' }))
  let connected = true
  let batching = options.batching ?? false
  let time = Date.parse('2026-09-28T10:00:00Z')
  let nextId = 0
  const adapters: SendRequestAdapters = {
    storage: memoryStorage(values),
    queueId: 'tab',
    statuses,
    status,
    send: (send) => {
      sent.push(send)
      frames.push([send.body])
    },
    canBatch: () => batching,
    sendBatch: (sends) => {
      sent.push(...sends)
      frames.push(sends.map((send) => send.body))
    },
    isConnected: () => connected,
    createId: () => id(++nextId),
    now: () => time,
    random: () => 0.5,
    onChange: (sends) => {
      changes.push(sends)
    },
  }
  const requests = opened(new SendRequests('relay.user.device', adapters))
  changes.length = 0
  return {
    requests,
    adapters,
    values,
    sent,
    frames,
    changes,
    statuses,
    status,
    disconnect: () => {
      connected = false
    },
    connect: () => {
      connected = true
    },
    negotiateBatching: (enabled: boolean) => {
      batching = enabled
    },
    advanceTime: (milliseconds: number) => {
      time += milliseconds
    },
  }
}

export function legacy(
  requestId: string,
  status: PendingSend['status'] = 'sending',
  targetChatId = chatId,
): PendingSend {
  return {
    requestId,
    chatId: targetChatId,
    body: 'Hello',
    createdAt: '2026-09-28T10:00:00Z',
    status,
  }
}

export function pending(
  requestId: string,
  status: PendingSend['status'] = 'sending',
  targetChatId = chatId,
): PendingSend {
  return {
    ...legacy(requestId, status, targetChatId),
    lane: targetChatId.startsWith('draft:') ? `direct:${targetChatId.slice(6)}` : targetChatId,
  }
}
