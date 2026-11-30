import type { MutableRefObject } from 'react'
import type { PendingSend } from '../entities/message/model'
import { SendRequests } from '../entities/message/sendRequests'
import { FrameType } from '../shared/api/generated/socket-vocabulary'
import type { api } from '../shared/api/http'
import { SEND_BATCH_PROTOCOL, sendSocketFrame } from '../shared/api/socket'
import { createUlid } from '../shared/lib/id'

export function createMessengerSendRequests(
  prefix: string,
  sessionApi: ReturnType<typeof api.forSession>,
  socketRef: MutableRefObject<WebSocket | null>,
  setPending: (pending: PendingSend[]) => void,
): SendRequests {
  return new SendRequests(prefix, {
    storage: {
      getItem: (key) => localStorage.getItem(key),
      setItem: (key, value) => localStorage.setItem(key, value),
    },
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
    onChange: setPending,
  })
}
