import type { PendingSend } from './model'
import { isUnresolved } from './sendStorage'

export const SEND_WINDOW = 4
export const SEND_GAP_MS = 75
const MAX_LANE_FAILURES = 6

export interface LaneState {
  lastDispatchAt: number
  failures: number
  notBefore: number
}

export function laneOf(send: PendingSend): string {
  return send.resolvedChatId ?? send.chatId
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

export function idleLane(): LaneState {
  return { lastDispatchAt: 0, failures: 0, notBefore: 0 }
}

export function backOffLane(lane: LaneState, now: number): void {
  lane.failures = Math.min(lane.failures + 1, MAX_LANE_FAILURES)
  lane.notBefore = now + Math.min(500 * 2 ** lane.failures, 30000) + Math.random() * 250
}
