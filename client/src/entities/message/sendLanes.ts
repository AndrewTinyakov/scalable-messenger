import { sendRetryDelay, type Random } from '../../shared/lib/retry'
import type { PendingSend } from './model'
import { isUnresolved } from './sendStorage'

export const SEND_WINDOW = 4
export const SEND_GAP_MS = 75
export const LEGACY_SEND_LANE = 'legacy'
export const SEND_BATCH_MAX_ITEMS = 8
export const SEND_BATCH_MAX_BYTES = 24000
const SEND_BATCH_ITEM_OVERHEAD_BYTES = 200
const MAX_SEND_FAILURES = 6

export interface LaneState {
  lastDispatchAt: number
}

export interface SendBackoff {
  failures: number
  notBefore: number
}

export function laneOf(send: PendingSend): string {
  return send.lane ?? LEGACY_SEND_LANE
}

export function sendLanes(sends: PendingSend[]): Map<string, PendingSend[]> {
  const lanes = new Map<string, PendingSend[]>()
  for (const send of sends) {
    if (!isUnresolved(send)) continue
    const key = laneOf(send)
    const lane = lanes.get(key)
    if (lane) lane.push(send)
    else lanes.set(key, [send])
  }
  return lanes
}

export function dispatchable(sends: PendingSend[]): PendingSend[] {
  const unresolved = sends.filter(isUnresolved)
  const barrier = unresolved.findIndex((send) => !send.lane)
  return barrier < 0 ? unresolved : unresolved.slice(0, Math.max(barrier, 1))
}

export function backOff(
  previous: SendBackoff | undefined,
  now: number,
  random: Random,
): SendBackoff {
  const failures = Math.min((previous?.failures ?? 0) + 1, MAX_SEND_FAILURES)
  return { failures, notBefore: now + sendRetryDelay(failures, random) }
}

function targetOf(send: PendingSend): string {
  return send.recipientId ? `draft:${send.recipientId}` : send.chatId
}

function itemBytes(send: PendingSend): number {
  return SEND_BATCH_ITEM_OVERHEAD_BYTES + new TextEncoder().encode(JSON.stringify(send.body)).length
}

export function sendBatchOf(
  queue: PendingSend[],
  eligible: (send: PendingSend) => boolean,
): PendingSend[] {
  const head = queue[0]
  if (!head?.lane) return head ? [head] : []
  const batch: PendingSend[] = []
  let bytes = 0
  for (const send of queue) {
    if (
      batch.length >= SEND_BATCH_MAX_ITEMS ||
      send.status !== 'sending' ||
      !send.lane ||
      targetOf(send) !== targetOf(head) ||
      (batch.length > 0 && !eligible(send))
    )
      break
    const cost = itemBytes(send)
    if (batch.length > 0 && bytes + cost > SEND_BATCH_MAX_BYTES) break
    bytes += cost
    batch.push(send)
  }
  return batch
}
