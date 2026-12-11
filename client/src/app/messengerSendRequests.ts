import type { MutableRefObject } from 'react'
import type { PendingSend } from '../entities/message/model'
import {
  SendRequests,
  type SendPersistence,
  type SendQueueLocks,
} from '../entities/message/sendRequests'
import { FrameType } from '../shared/api/generated/socket-vocabulary'
import type { api } from '../shared/api/http'
import { SEND_BATCH_PROTOCOL, sendSocketFrame } from '../shared/api/socket'
import { createUlid } from '../shared/lib/id'

function browserLocks(): SendQueueLocks | undefined {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return undefined
  return {
    claim: (name, wait, signal) =>
      new Promise((resolve) => {
        let release: () => void = () => {}
        const held = new Promise<void>((done) => {
          release = done
        })
        locks
          .request(name, wait ? { signal } : { ifAvailable: true }, async (lock) => {
            if (!lock) return resolve(null)
            resolve(release)
            await held
          })
          .catch(() => resolve(null))
      }),
  }
}

function storageKeys(): string[] {
  const keys: string[] = []
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key !== null) keys.push(key)
    }
  } catch {}
  return keys
}

export function createMessengerSendRequests(
  prefix: string,
  sessionApi: ReturnType<typeof api.forSession>,
  socketRef: MutableRefObject<WebSocket | null>,
  setPending: (pending: PendingSend[]) => void,
  setPersistence: (persistence: SendPersistence) => void,
): SendRequests {
  const locks = browserLocks()
  return new SendRequests(prefix, {
    storage: locks
      ? {
          getItem: (key) => localStorage.getItem(key),
          setItem: (key, value) => localStorage.setItem(key, value),
          removeItem: (key) => localStorage.removeItem(key),
          keys: storageKeys,
        }
      : undefined,
    queueId: createUlid(),
    locks,
    subscribe: (listener) => {
      if (typeof window === 'undefined') return () => {}
      const onStorage = (event: StorageEvent) => {
        if (event.key && event.newValue !== null) listener(event.key)
      }
      window.addEventListener('storage', onStorage)
      return () => window.removeEventListener('storage', onStorage)
    },
    onPersistence: setPersistence,
    statuses: (ids) => sessionApi.sendStatuses(ids),
    status: (id) => sessionApi.sendStatus(id),
    send: (send) => {
      const socket = socketRef.current
      if (socket?.readyState !== WebSocket.OPEN) throw new Error('Socket disconnected')
      sendSocketFrame(socket, {
        type: FrameType.SEND,
        version: 1,
        ...(send.recipientId ? { recipientId: send.recipientId } : { chatId: send.chatId }),
        requestId: send.requestId,
        body: send.body,
        ...(send.replyToMessageId ? { replyToMessageId: send.replyToMessageId } : {}),
        ...(send.forwardFromChatId && send.forwardFromMessageId
          ? {
              forwardFromChatId: send.forwardFromChatId,
              forwardFromMessageId: send.forwardFromMessageId,
            }
          : {}),
      })
    },
    canBatch: () =>
      socketRef.current?.readyState === WebSocket.OPEN &&
      socketRef.current.protocol === SEND_BATCH_PROTOCOL,
    sendBatch: (sends) => {
      const socket = socketRef.current
      if (socket?.readyState !== WebSocket.OPEN) throw new Error('Socket disconnected')
      const first = sends[0]
      sendSocketFrame(socket, {
        type: FrameType.SEND_BATCH,
        version: 1,
        ...(first.recipientId ? { recipientId: first.recipientId } : { chatId: first.chatId }),
        items: sends.map((send) => ({
          requestId: send.requestId,
          body: send.body,
          ...(send.replyToMessageId ? { replyToMessageId: send.replyToMessageId } : {}),
          ...(send.forwardFromChatId && send.forwardFromMessageId
            ? {
                forwardFromChatId: send.forwardFromChatId,
                forwardFromMessageId: send.forwardFromMessageId,
              }
            : {}),
        })),
      })
    },
    isConnected: () => socketRef.current?.readyState === WebSocket.OPEN,
    createId: createUlid,
    now: Date.now,
    random: Math.random,
    onChange: setPending,
  })
}
