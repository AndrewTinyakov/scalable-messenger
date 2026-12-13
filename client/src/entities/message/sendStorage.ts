import { isDateTime, isId, isRecord } from '../../shared/lib/validation'
import { MAX_VISIBLE_MESSAGES } from './historyWindow'
import type { PendingSend } from './model'

export const MAX_UNRESOLVED_SENDS = 256
const MAX_REJECTED_SENDS = 100
const sendStates = new Set(['sending', 'retryable', 'queued', 'saved', 'rejected'])

export function isUnresolved(send: PendingSend): boolean {
  return send.status === 'sending' || send.status === 'retryable' || send.status === 'queued'
}

function isLaneKey(value: unknown): boolean {
  return (
    typeof value === 'string' && (value.startsWith('direct:') ? isId(value.slice(7)) : isId(value))
  )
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
  if (value.overdue !== undefined && (value.overdue !== true || value.status !== 'queued'))
    return false
  if (
    value.queuedAt !== undefined &&
    (typeof value.queuedAt !== 'number' ||
      !Number.isFinite(value.queuedAt) ||
      value.queuedAt < 0 ||
      value.status !== 'queued')
  )
    return false
  if (value.messageId !== undefined && !isId(value.messageId)) return false
  if (
    value.lane !== undefined &&
    (draft ? value.lane !== `direct:${value.recipientId}` : !isLaneKey(value.lane))
  )
    return false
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

export const SEND_SNAPSHOT_VERSION = 2
const MAX_RETIRED_SENDS = 512

export type SendStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
  keys(): string[]
}

export interface SendSnapshot {
  sends: PendingSend[]
  retired: string[]
  legacyImports: string[]
  discardedTargets: [string, number][]
  legacyArray?: true
}

function isDiscardedTarget(value: unknown): value is [string, number] {
  if (!Array.isArray(value) || value.length !== 2) return false
  const [target, cutoff] = value
  return (
    (isId(target) ||
      (typeof target === 'string' && target.startsWith('draft:') && isId(target.slice(6)))) &&
    typeof cutoff === 'number' &&
    Number.isSafeInteger(cutoff) &&
    cutoff >= 0
  )
}

function storedSends(parsed: unknown): PendingSend[] {
  if (!Array.isArray(parsed)) return []
  const seen = new Set<string>()
  return retainSends(
    parsed.filter(isStoredSend).filter((send) => {
      if (send.status === 'saved' || seen.has(send.requestId)) return false
      seen.add(send.requestId)
      return true
    }),
  )
}

export function readSendSnapshot(
  storage: Pick<Storage, 'getItem'>,
  key: string,
): SendSnapshot | null {
  try {
    const value = storage.getItem(key)
    if (!value) return null
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) {
      const sends = storedSends(parsed)
      return {
        sends,
        retired: [],
        legacyImports: sends.map((send) => send.requestId),
        discardedTargets: [],
        legacyArray: true,
      }
    }
    if (!isRecord(parsed) || parsed.version !== SEND_SNAPSHOT_VERSION) return null
    return {
      sends: storedSends(parsed.sends),
      retired: Array.isArray(parsed.retired)
        ? parsed.retired.filter(isId).slice(-MAX_RETIRED_SENDS)
        : [],
      legacyImports: Array.isArray(parsed.legacyImports) ? parsed.legacyImports.filter(isId) : [],
      discardedTargets: Array.isArray(parsed.discardedTargets)
        ? parsed.discardedTargets.filter(isDiscardedTarget)
        : [],
    }
  } catch {
    return null
  }
}

export function writeSendSnapshot(
  storage: Pick<Storage, 'setItem' | 'removeItem'>,
  key: string,
  snapshot: SendSnapshot,
): boolean {
  try {
    const sends = snapshot.sends.filter((send) => send.status !== 'saved')
    if (snapshot.legacyArray) storage.setItem(key, JSON.stringify(sends))
    else if (
      !sends.length &&
      !snapshot.retired.length &&
      !snapshot.legacyImports.length &&
      !snapshot.discardedTargets.length
    )
      storage.removeItem(key)
    else
      storage.setItem(key, JSON.stringify({ ...snapshot, version: SEND_SNAPSHOT_VERSION, sends }))
    return true
  } catch {
    return false
  }
}

export function clearSendSnapshot(storage: SendStorage, key: string): boolean {
  try {
    storage.removeItem(key)
    return true
  } catch {
    try {
      storage.setItem(
        key,
        JSON.stringify({
          version: SEND_SNAPSHOT_VERSION,
          sends: [],
          retired: [],
          legacyImports: [],
          discardedTargets: [],
        }),
      )
      return true
    } catch {
      return false
    }
  }
}

export function retire(retired: string[], requestIds: Iterable<string>): string[] {
  const next = [...retired]
  const known = new Set(next)
  for (const requestId of requestIds)
    if (!known.has(requestId)) {
      known.add(requestId)
      next.push(requestId)
    }
  return next.slice(-MAX_RETIRED_SENDS)
}

export function mergeByCreation(own: PendingSend[], adopted: PendingSend[]): PendingSend[] {
  const merged: PendingSend[] = []
  let left = 0
  let right = 0
  while (left < own.length && right < adopted.length)
    merged.push(
      Date.parse(adopted[right].createdAt) < Date.parse(own[left].createdAt)
        ? adopted[right++]
        : own[left++],
    )
  return [...merged, ...own.slice(left), ...adopted.slice(right)]
}
