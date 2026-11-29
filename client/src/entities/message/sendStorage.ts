import { isDateTime, isId, isRecord } from '../../shared/lib/validation'
import { MAX_VISIBLE_MESSAGES } from './historyWindow'
import type { PendingSend } from './model'

export const MAX_UNRESOLVED_SENDS = 256
const MAX_REJECTED_SENDS = 100
const sendStates = new Set(['sending', 'retryable', 'queued', 'saved', 'rejected'])

export function isUnresolved(send: PendingSend): boolean {
  return send.status === 'sending' || send.status === 'retryable' || send.status === 'queued'
}

function isStoredSend(value: unknown): value is PendingSend {
  if (!isRecord(value)) return false
  const draft = typeof value.chatId === 'string' && value.chatId.startsWith('draft:')
  const validChat = isId(value.chatId) || (draft && isId((value.chatId as string).slice(6)))
  if (
    !validChat ||
    !isId(value.requestId) ||
    typeof value.body !== 'string' ||
    !value.body.trim() ||
    [...value.body].length > 4000 ||
    !isDateTime(value.createdAt) ||
    typeof value.status !== 'string' ||
    !sendStates.has(value.status)
  )
    return false
  if (value.replyToMessageId !== undefined && (!isId(value.replyToMessageId) || draft)) return false
  const forward = [value.forwardFromChatId, value.forwardFromMessageId, value.forwardedFromUserId]
  if (
    forward.some((field) => field !== undefined) &&
    (!forward.every(isId) || value.replyToMessageId !== undefined || draft)
  )
    return false
  if (value.reason !== undefined && typeof value.reason !== 'string') return false
  if (value.messageId !== undefined && !isId(value.messageId)) return false
  if (value.peerId !== undefined && (draft || !isId(value.peerId))) return false
  return draft
    ? isId(value.recipientId) && value.chatId === `draft:${value.recipientId}`
    : value.recipientId === undefined
}

export function retainSends(sends: PendingSend[]): PendingSend[] {
  const saved = new Set(
    sends
      .filter((send) => send.status === 'saved')
      .slice(-MAX_VISIBLE_MESSAGES)
      .map((send) => send.requestId),
  )
  const rejected = new Set(
    sends
      .filter((send) => send.status === 'rejected')
      .slice(-MAX_REJECTED_SENDS)
      .map((send) => send.requestId),
  )
  return sends.filter(
    (send) =>
      (send.status !== 'saved' || saved.has(send.requestId)) &&
      (send.status !== 'rejected' || rejected.has(send.requestId)),
  )
}

export function readStoredSends(storage: Pick<Storage, 'getItem'>, key: string): PendingSend[] {
  try {
    const value = storage.getItem(key)
    const parsed: unknown = value ? JSON.parse(value) : []
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    let unresolved = 0
    return retainSends(
      parsed.filter(isStoredSend).filter((send) => {
        if (send.status === 'saved') return false
        if (seen.has(send.requestId)) return false
        if (send.status !== 'rejected' && ++unresolved > MAX_UNRESOLVED_SENDS) return false
        seen.add(send.requestId)
        return true
      }),
    )
  } catch {
    return []
  }
}

export function storedWithPeerLanes(storage: Pick<Storage, 'getItem'>, key: string): boolean {
  try {
    return storage.getItem(`${key}.lanes`) === 'peer'
  } catch {
    return false
  }
}

export function markPeerLanes(storage: Pick<Storage, 'setItem'>, key: string): void {
  try {
    storage.setItem(`${key}.lanes`, 'peer')
  } catch {}
}

export function writeStoredSends(
  storage: Pick<Storage, 'setItem'>,
  key: string,
  sends: PendingSend[],
): void {
  try {
    storage.setItem(key, JSON.stringify(sends.filter((send) => send.status !== 'saved')))
  } catch {}
}
