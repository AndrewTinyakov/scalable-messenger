import type { PendingSend } from './model'
import { isUnresolved } from './sendStorage'

export const SEND_WINDOW = 4
export const SEND_GAP_MS = 75
const MAX_SEND_FAILURES = 6

export interface LaneState {
  lastDispatchAt: number
}

export interface SendBackoff {
  failures: number
  notBefore: number
}

export function laneOf(send: PendingSend): string {
  const peerId = send.recipientId ?? send.peerId
  return peerId ? `direct:${peerId}` : send.chatId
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

export function backOff(previous: SendBackoff | undefined, now: number): SendBackoff {
  const failures = Math.min((previous?.failures ?? 0) + 1, MAX_SEND_FAILURES)
  return {
    failures,
    notBefore: now + Math.min(500 * 2 ** failures, 30000) + Math.random() * 250,
  }
}
