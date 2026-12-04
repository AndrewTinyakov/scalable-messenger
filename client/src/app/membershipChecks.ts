import type { Chat } from '../entities/chat/model'
import { ApiError } from '../shared/api/http'
import { reconnectDelay } from '../shared/lib/reconnect'
import type { MembershipEvidence } from './useChatDirectory'

export const MEMBERSHIP_CHECK_ATTEMPTS = 3

export type RemovalPosition = { room: string; sequence: string }

export interface MembershipCheckRuntime {
  refreshChats(): Promise<unknown>
  beginRowRequest(): number
  evidence(chatId: string): MembershipEvidence
  lookup(chatId: string): Promise<Chat>
  install(chat: Chat, generation: number): void
  pause(chatId: string): void
  resume(chatId: string): void
  removed(chatId: string, readAt?: number): void
  restored(chatId: string): void
}

type Check = {
  removedAt: number
  attempts: number
  present: number
  absent: number
  absentReadAt?: number
  positions: Map<string, bigint>
  phase: 'checking' | 'waiting' | 'parked'
  timer?: ReturnType<typeof setTimeout>
  wake?: () => void
}

type Verdict = 'member' | 'removed' | 'unknown'

export class MembershipChecks {
  private readonly checks = new Map<string, Check>()
  private closed = false

  constructor(private readonly runtime: () => MembershipCheckRuntime) {}

  open(): void {
    this.closed = false
  }

  suspect(chatId: string, position?: RemovalPosition): void {
    if (this.closed) return
    const runtime = this.runtime()
    runtime.pause(chatId)
    const existing = this.checks.get(chatId)
    const positions = existing?.positions ?? new Map<string, bigint>()
    let newerRemoval = false
    if (position) {
      const previous = positions.get(position.room)
      const next = BigInt(position.sequence)
      newerRemoval = previous === undefined || next > previous
      if (newerRemoval) positions.set(position.room, next)
    }
    if (existing && !newerRemoval && runtime.evidence(chatId).joined <= existing.removedAt) return
    const removedAt = runtime.beginRowRequest()
    if (existing) {
      existing.removedAt = removedAt
      existing.attempts = 0
      if (existing.phase === 'parked') void this.run(chatId, existing, false)
      return
    }
    const check: Check = {
      removedAt,
      attempts: 0,
      present: 0,
      absent: 0,
      positions,
      phase: 'checking',
    }
    this.checks.set(chatId, check)
    void this.run(chatId, check, true)
  }

  retryParked(): void {
    for (const [chatId, check] of this.checks) {
      if (check.phase === 'waiting') {
        clearTimeout(check.timer)
        check.wake?.()
      }
      if (check.phase !== 'parked') continue
      check.attempts = 0
      void this.run(chatId, check, false)
    }
  }

  reconsider(): void {
    for (const [chatId, check] of this.checks)
      if (check.phase === 'parked') this.settle(chatId, check)
  }

  close(): void {
    this.closed = true
    for (const check of this.checks.values()) {
      clearTimeout(check.timer)
      check.wake?.()
    }
    this.checks.clear()
  }

  private verdict(evidence: MembershipEvidence, check: Check): Verdict {
    const present = Math.max(evidence.present, check.present)
    const absent = Math.max(evidence.absent, check.absent)
    if (present > check.removedAt && present > absent) return 'member'
    if (absent > check.removedAt && absent > present && absent > evidence.joined) return 'removed'
    return 'unknown'
  }

  private settle(chatId: string, check: Check): boolean {
    if (this.checks.get(chatId) !== check) return true
    const runtime = this.runtime()
    const evidence = runtime.evidence(chatId)
    const verdict = this.verdict(evidence, check)
    if (verdict === 'unknown') return false
    this.checks.delete(chatId)
    if (verdict === 'removed')
      runtime.removed(
        chatId,
        check.absent >= evidence.absent ? check.absentReadAt : evidence.absentReadAt,
      )
    else {
      runtime.resume(chatId)
      runtime.restored(chatId)
    }
    return true
  }

  private async run(chatId: string, check: Check, reuseRefresh: boolean): Promise<void> {
    check.phase = 'checking'
    if (reuseRefresh) {
      await Promise.resolve()
      if (this.closed || this.checks.get(chatId) !== check) return
      await this.runtime().refreshChats()
      if (this.closed || this.settle(chatId, check)) return
    }
    while (!this.closed && this.checks.get(chatId) === check) {
      if (this.settle(chatId, check)) return
      if (check.attempts >= MEMBERSHIP_CHECK_ATTEMPTS) {
        check.phase = 'parked'
        return
      }
      check.attempts += 1
      const runtime = this.runtime()
      const generation = runtime.beginRowRequest()
      const readAt = Date.now()
      try {
        const chat = await runtime.lookup(chatId)
        if (this.closed || this.checks.get(chatId) !== check) return
        if (generation > check.removedAt) {
          check.present = Math.max(check.present, generation)
          runtime.install(chat, generation)
        }
      } catch (cause) {
        if (this.closed || this.checks.get(chatId) !== check) return
        if (cause instanceof ApiError && cause.status === 404) {
          check.absent = generation
          check.absentReadAt = readAt
        } else await this.wait(check)
      }
    }
  }

  private wait(check: Check): Promise<void> {
    check.phase = 'waiting'
    return new Promise((resolve) => {
      check.wake = () => {
        check.wake = undefined
        check.phase = 'checking'
        resolve()
      }
      check.timer = setTimeout(() => check.wake?.(), reconnectDelay(check.attempts))
    })
  }
}
