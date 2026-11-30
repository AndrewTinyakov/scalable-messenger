import { vi } from 'vitest'
import type { PendingSend } from './model'
import { SendRequests, type SendRequestAdapters, type SendResult } from './sendRequests'

export function id(index: number): string {
  return String(index).padStart(26, '0')
}
export const chatId = id(10000)
export const recipientId = id(10001)
export const resolvedChatId = id(10002)
export const messageId = id(10003)
export const draftChatId = `draft:${recipientId}`

export function setup(initial: PendingSend[] = [], options: { batching?: boolean } = {}) {
  const values = new Map<string, string>([['relay.user.device.pending', JSON.stringify(initial)]])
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
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value)
      },
    },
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
    onChange: (sends) => {
      changes.push(sends)
    },
  }
  const requests = new SendRequests('relay.user.device', adapters)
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
