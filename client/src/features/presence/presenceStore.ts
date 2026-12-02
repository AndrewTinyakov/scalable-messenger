import { FrameType } from '../../shared/api/generated/socket-vocabulary'
import type {
  OutgoingSocketFrame,
  PresenceConfig,
  PresenceStatus,
  SocketEvent,
} from '../../shared/api/socket'

export type PresenceSource = 'sidebar' | 'header' | 'members' | 'profile'

const BUDGETS: Record<PresenceSource, number> = {
  sidebar: 200,
  members: 500,
  header: 10,
  profile: 10,
}
const PINNED: PresenceSource[] = ['header', 'profile']
const FILL_ORDER: PresenceSource[] = ['members', 'sidebar']

export const MAX_WATCHED = 500
export const UNWATCH_DELAY_MS = 10_000
const SEND_BURST = 4
const SEND_INTERVAL_MS = 1000
const RATE_LIMIT_RETRY_MS = 3000
export const WATCH_RETRY_MAX_MS = 48_000
const WATCH_RETRY_QUIET_MS = 60_000
const WATCH_RETRY_JITTER_MS = 1000
const RETRIED_WATCH_ERRORS = ['RATE_LIMITED', 'DEPENDENCY_UNAVAILABLE']
export const DENIED_RETRY_MS = 60_000

type WatchRetry = {
  phase: 'idle' | 'waiting' | 'ready'
  at: number
  delay: number
  failedAt: number
}

const idleRetry = (): WatchRetry => ({
  phase: 'idle',
  at: Infinity,
  delay: RATE_LIMIT_RETRY_MS,
  failedAt: -Infinity,
})

export type PresenceView = PresenceStatus | { userId: string; unavailable: true }

export type PresenceSnapshot = {
  statuses: ReadonlyMap<string, PresenceView>
  onlineCounts: ReadonlyMap<string, { online: number; members: number }>
}

export class PresenceStore {
  private consumers = new Map<PresenceSource, Map<object, readonly string[]>>()
  private sent = new Set<string>()
  private removals = new Map<string, number>()
  private statuses = new Map<string, PresenceView>()
  private onlineCounts = new Map<string, { online: number; members: number }>()
  private countWanted: string | undefined
  private countSent: string | undefined | null
  private listeners = new Set<() => void>()
  private snapshot: PresenceSnapshot = { statuses: this.statuses, onlineCounts: this.onlineCounts }
  private send: ((frame: OutgoingSocketFrame) => void) | null = null
  private released = false
  private resyncAt: number | undefined
  private presenceRetry = idleRetry()
  private countRetry = idleRetry()
  private presenceReset = false
  private countResend = false
  private deniedRetryAt: number | undefined
  private timer?: ReturnType<typeof setTimeout>
  private timerAt = Infinity
  private sendTokens = SEND_BURST
  private refilledAt = -Infinity
  config: PresenceConfig = {
    idleAfterHiddenMs: 5000,
    idleAfterInputMs: 30000,
    releaseAfterHiddenMs: 300000,
  }

  constructor(
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = () => this.snapshot

  watch(source: PresenceSource, consumer: object, ids: readonly string[]) {
    const consumers = this.consumers.get(source) ?? new Map<object, readonly string[]>()
    if (ids.length) consumers.set(consumer, ids)
    else consumers.delete(consumer)
    this.consumers.set(source, consumers)
    this.schedule(this.now())
  }

  watchOnlineCount(chatId: string | undefined, members = 0) {
    const key = chatId ? `${chatId}:${members}` : undefined
    if (key === this.countWanted) return
    this.countWanted = key
    this.pruneCounts()
    this.schedule(this.now())
  }

  connect(send: ((frame: OutgoingSocketFrame) => unknown) | null) {
    this.resync(
      send &&
        ((frame) => {
          if (send(frame) === false) this.detach()
        }),
    )
  }

  private resync(send: ((frame: OutgoingSocketFrame) => void) | null) {
    this.presenceRetry = idleRetry()
    this.countRetry = idleRetry()
    this.resetWatches(send)
  }

  private countSentTo(key: string | undefined) {
    this.countSent = key
    this.countResend = false
    this.countRetry.phase = 'idle'
    this.pruneCounts()
  }

  private pruneCounts() {
    const kept = [this.countWanted, this.countSent].map((value) => value?.split(':')[0])
    const stale = [...this.onlineCounts.keys()].filter((chatId) => !kept.includes(chatId))
    if (!stale.length) return
    this.onlineCounts = new Map(this.onlineCounts)
    stale.forEach((chatId) => this.onlineCounts.delete(chatId))
    this.publish()
  }

  private detach() {
    this.send = null
    this.clearTimer()
  }

  private resetWatches(send: ((frame: OutgoingSocketFrame) => void) | null) {
    if (send === null || send !== this.send) {
      this.countSent = this.countWanted === undefined ? undefined : null
      this.countResend = false
      this.pruneCounts()
    }
    this.countRetry.phase = 'idle'
    this.send = send
    this.sent.clear()
    this.removals.clear()
    this.resyncAt = undefined
    this.deniedRetryAt = undefined
    this.clearTimer()
    if (!send) return
    this.resetPresence(send)
    if (this.send !== send) return
    this.spend(this.now())
    if (this.released) {
      send({ type: 'watch_online_count', version: 1 })
      if (this.send !== send) return
      this.countSentTo(undefined)
    }
    this.schedule(this.now())
  }

  private resetPresence(send: (frame: OutgoingSocketFrame) => void) {
    const add = this.released ? [] : [...this.desired()]
    this.forget([...this.statuses.keys()].filter((id) => !add.includes(id)))
    send({ type: 'watch_presence', version: 1, reset: true, add })
    this.sent = new Set(add)
    this.removals.clear()
    this.presenceReset = false
    this.presenceRetry.phase = 'idle'
  }

  setReleased(released: boolean) {
    if (released === this.released) return
    this.released = released
    if (!this.send) return
    if (this.resyncAt !== undefined) return this.schedule(this.resyncAt)
    if (this.presenceRetry.phase === 'idle' && this.countRetry.phase === 'idle')
      return this.resetWatches(this.send)
    this.presenceReset = true
    this.countResend = true
    this.schedule(this.now())
  }

  onEvent = (event: SocketEvent): boolean => {
    if (event.type === 'error' && !event.requestId && RETRIED_WATCH_ERRORS.includes(event.code)) {
      if (event.command === FrameType.WATCH_PRESENCE) this.failWatch(this.presenceRetry)
      else if (event.command === FrameType.WATCH_ONLINE_COUNT) this.failWatch(this.countRetry)
      else if (event.command === undefined) {
        this.resyncAt ??= this.now() + RATE_LIMIT_RETRY_MS
        this.schedule(this.resyncAt)
      }
      return false
    }
    if (event.type === 'chat_created' || event.type === 'membership_changed') this.retryDenied()
    if (event.type === 'membership_changed' || event.type === 'member_removed') {
      if (!this.released && this.countWanted?.startsWith(`${event.chatId}:`)) {
        this.countResend = true
        this.schedule(this.now())
      }
      return false
    }
    if (event.type === 'presence_config') {
      const { idleAfterHiddenMs, idleAfterInputMs, releaseAfterHiddenMs } = event
      this.config = { idleAfterHiddenMs, idleAfterInputMs, releaseAfterHiddenMs }
      return true
    }
    if (event.type === 'online_count') {
      if (
        event.chatId !== this.countWanted?.split(':')[0] &&
        event.chatId !== this.countSent?.split(':')[0]
      )
        return true
      this.onlineCounts = new Map(this.onlineCounts).set(event.chatId, {
        online: event.online,
        members: event.members,
      })
      this.publish()
      return true
    }
    if (event.type !== 'presence') return false
    this.statuses = new Map(this.statuses)
    for (const status of event.statuses) this.statuses.set(status.userId, status)
    for (const userId of event.unavailable ?? [])
      this.statuses.set(userId, { userId, unavailable: true })
    if (event.unavailable?.length && this.deniedRetryAt === undefined) {
      this.deniedRetryAt = this.now() + DENIED_RETRY_MS
      this.schedule(this.deniedRetryAt)
    }
    this.publish()
    return true
  }

  private failWatch(retry: WatchRetry) {
    const now = this.now()
    if (now - retry.failedAt >= WATCH_RETRY_QUIET_MS) retry.delay = RATE_LIMIT_RETRY_MS
    retry.failedAt = now
    if (retry.phase !== 'idle') return
    retry.phase = 'waiting'
    retry.at = now + retry.delay + Math.floor(this.random() * WATCH_RETRY_JITTER_MS)
    retry.delay = Math.min(retry.delay * 2, WATCH_RETRY_MAX_MS)
    this.schedule(retry.at)
  }

  private retryPending(retry: WatchRetry, now: number): boolean {
    if (retry.phase !== 'waiting') return false
    if (now < retry.at) return true
    retry.phase = 'ready'
    return false
  }

  private scheduleRetries() {
    for (const retry of [this.presenceRetry, this.countRetry])
      if (retry.phase === 'waiting') this.schedule(retry.at)
  }

  private retryDenied() {
    const denied = [...this.sent].filter((id) => {
      const view = this.statuses.get(id)
      return view && 'unavailable' in view
    })
    denied.forEach((id) => this.sent.delete(id))
    if (denied.length) this.schedule(this.now())
  }

  private forget(ids: string[]) {
    if (!ids.length) return
    this.statuses = new Map(this.statuses)
    ids.forEach((id) => this.statuses.delete(id))
    this.publish()
  }

  private publish() {
    this.snapshot = { statuses: this.statuses, onlineCounts: this.onlineCounts }
    this.listeners.forEach((listener) => listener())
  }

  private ids(source: PresenceSource): string[] {
    const union = new Set<string>()
    for (const ids of this.consumers.get(source)?.values() ?? []) ids.forEach((id) => union.add(id))
    return [...union].slice(0, BUDGETS[source])
  }

  private desired(): Set<string> {
    const ids = new Set<string>()
    for (const source of PINNED) this.ids(source).forEach((id) => ids.add(id))
    for (const source of FILL_ORDER)
      for (const id of this.ids(source)) {
        if (ids.size >= MAX_WATCHED) break
        ids.add(id)
      }
    return ids
  }

  private clearTimer() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.timerAt = Infinity
  }

  private refill(now: number) {
    const earned = (now - this.refilledAt) / SEND_INTERVAL_MS
    this.sendTokens = Math.min(SEND_BURST, this.sendTokens + earned)
    this.refilledAt = now
  }

  private spend(now: number) {
    if (!this.send) return
    this.refill(now)
    this.sendTokens -= 1
  }

  private nextSendAt() {
    const now = this.now()
    this.refill(now)
    return this.sendTokens >= 1 ? now : now + (1 - this.sendTokens) * SEND_INTERVAL_MS
  }

  private schedule(at: number) {
    if (!this.send) return
    const due = Math.max(at, this.nextSendAt())
    if (due >= this.timerAt) return
    clearTimeout(this.timer)
    this.timerAt = due
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        this.timerAt = Infinity
        this.flush()
      },
      Math.max(0, due - this.now()),
    )
  }

  private flush() {
    const send = this.send
    if (!send) return
    const now = this.now()
    if (this.resyncAt !== undefined) {
      if (now < this.resyncAt) return this.schedule(this.resyncAt)
      this.resync(send)
      if (!this.released) this.countResend = true
      return this.schedule(this.now())
    }
    const presenceWaiting = this.retryPending(this.presenceRetry, now)
    const countWaiting = this.retryPending(this.countRetry, now)
    if (!presenceWaiting && (this.presenceReset || this.presenceRetry.phase === 'ready')) {
      this.resetPresence(send)
      this.spend(now)
      return this.schedule(now)
    }
    if (this.released) {
      const resend = this.countResend || this.countRetry.phase === 'ready'
      if (!countWaiting && (resend || this.countSent !== undefined)) {
        send({ type: 'watch_online_count', version: 1 })
        if (this.send !== send) return
        this.countSentTo(undefined)
        this.spend(now)
      }
      return this.scheduleRetries()
    }
    if (this.deniedRetryAt !== undefined && now >= this.deniedRetryAt) {
      this.deniedRetryAt = undefined
      this.retryDenied()
    }
    const desired = this.desired()
    const add = [...desired].filter((id) => !this.sent.has(id))
    for (const id of desired) this.removals.delete(id)
    for (const id of this.sent)
      if (!desired.has(id) && !this.removals.has(id)) this.removals.set(id, now)
    const remove = [...this.removals]
      .filter(([, since]) => now - since >= UNWATCH_DELAY_MS)
      .map(([id]) => id)
    const lingering = [...this.removals].sort((a, b) => a[1] - b[1]).map(([id]) => id)
    for (const id of lingering) {
      if (this.sent.size - remove.length + add.length <= MAX_WATCHED) break
      if (!remove.includes(id)) remove.push(id)
    }
    const resend = this.countResend || this.countRetry.phase === 'ready'
    if (!countWaiting && (resend || this.countWanted !== this.countSent)) {
      const chatId = this.countWanted?.split(':')[0]
      send({ type: 'watch_online_count', version: 1, ...(chatId ? { chatId } : {}) })
      if (this.send !== send) return
      this.countSentTo(this.countWanted)
      this.spend(now)
      this.schedule(now)
      return
    }
    if (!presenceWaiting) {
      remove.forEach((id) => {
        this.sent.delete(id)
        this.removals.delete(id)
      })
      this.forget(remove)
      add.forEach((id) => this.sent.add(id))
      if (add.length || remove.length) {
        send({ type: 'watch_presence', version: 1, add, remove })
        this.spend(now)
      }
    }
    if (!presenceWaiting && this.removals.size)
      this.schedule(Math.min(...this.removals.values()) + UNWATCH_DELAY_MS)
    if (this.deniedRetryAt !== undefined) this.schedule(this.deniedRetryAt)
    this.scheduleRetries()
  }
}
