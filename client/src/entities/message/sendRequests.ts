import type { components } from '../../shared/api/generated/schema'
import { advanceSend, type ForwardSource, type PendingSend, type SendState } from './model'
import {
  backOff,
  laneOf,
  SEND_GAP_MS,
  SEND_WINDOW,
  sendLanes,
  type LaneState,
  type SendBackoff,
} from './sendLanes'
import {
  isUnresolved,
  MAX_UNRESOLVED_SENDS,
  readStoredSends,
  retainSends,
  writeStoredSends,
} from './sendStorage'

export type SendResult = components['schemas']['SendStatusResponse']

export interface SavedSend {
  chatId: string
  draftChatId?: string
}

export interface SendRequestAdapters {
  storage: Pick<Storage, 'getItem' | 'setItem'>
  statuses(requestIds: string[]): Promise<{ requestId: string; result: SendResult }[]>
  status(requestId: string): Promise<SendResult>
  send(send: PendingSend): void
  isConnected(): boolean
  createId(): string
  now(): number
  onChange(sends: PendingSend[]): void
}

const CONFIRMATION_CHECK_MS = 10000
const CONFIRMATION_RECHECK_MS = 1000
const CONFIRMATION_WINDOW_MS = 60000
const CONFIRMATION_RESENDS = 3
const SEND_STATUS_BATCH_SIZE = 100
const PENDING_CONFIRMATION = 'Confirmation is still pending. Try again to check and resend safely.'

type Flight =
  { phase: 'awaiting-answer' | 'awaiting-result'; checkAt: number } | { phase: 'checking' }

interface ConfirmationCycle {
  resends: number
  deadline: number
  uncertain: boolean
}

type Timer =
  { phase: 'idle' } | { phase: 'armed'; at: number; timer: ReturnType<typeof setTimeout> }

type Reconciliation =
  | { phase: 'ready' | 'polling'; failures: number }
  | { phase: 'backoff'; failures: number; until: number }

interface Poll {
  saved: SavedSend[]
  outcome: 'done' | 'busy' | 'failed'
}

export class SendRequests {
  resolved?: (saved: SavedSend[]) => void
  private sends: PendingSend[]
  private readonly key: string
  private readonly flights = new Map<string, Flight>()
  private readonly cycles = new Map<string, ConfirmationCycle>()
  private readonly lanes = new Map<string, LaneState>()
  private readonly unverified = new Set<string>()
  private readonly backoffs = new Map<string, SendBackoff>()
  private readonly directChats = new Map<string, string>()
  private pacer: Timer = { phase: 'idle' }
  private checker: Timer = { phase: 'idle' }
  private nextSendAt = 0
  private pumping = false
  private repump = false
  private reconciliation: Reconciliation = { phase: 'ready', failures: 0 }
  private retryIntent = 1
  private generation = 0
  private handledRetryIntent = 0

  constructor(
    prefix: string,
    private readonly adapters: SendRequestAdapters,
  ) {
    this.key = `${prefix}.pending`
    this.sends = readStoredSends(adapters.storage, this.key)
    for (const send of this.sends) {
      if (isUnresolved(send)) this.unverified.add(send.requestId)
      if (send.recipientId && send.resolvedChatId)
        this.directChats.set(send.recipientId, send.resolvedChatId)
    }
    writeStoredSends(adapters.storage, this.key, this.sends)
  }

  list(): PendingSend[] {
    return [...this.sends]
  }

  start(
    chatId: string,
    body: string,
    replyToMessageId?: string,
    forward?: ForwardSource,
  ): { ok: boolean; error?: string } {
    const trimmed = forward ? body : body.trim()
    if (!trimmed.trim() || [...trimmed].length > 4000) return { ok: false }
    if (forward && (replyToMessageId || chatId.startsWith('draft:'))) return { ok: false }
    if (this.sends.filter(isUnresolved).length >= MAX_UNRESOLVED_SENDS) return { ok: false }
    const recipientId = chatId.startsWith('draft:') ? chatId.slice(6) : undefined
    const resolvedChatId = recipientId ? this.directChats.get(recipientId) : undefined
    const send: PendingSend = {
      chatId,
      recipientId,
      ...(resolvedChatId ? { resolvedChatId } : {}),
      requestId: this.adapters.createId(),
      body: trimmed,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(forward
        ? {
            forwardFromChatId: forward.chatId,
            forwardFromMessageId: forward.messageId,
            forwardedFromUserId: forward.authorId,
          }
        : {}),
      createdAt: new Date(this.adapters.now()).toISOString(),
      status: 'sending',
      dispatched: false,
    }
    this.commit([...this.sends, send])
    this.pump()
    return { ok: true }
  }

  queued(requestId: string): void {
    const send = this.find(requestId)
    if (!send || !isUnresolved(send)) return
    this.advance(requestId, 'queued')
    const flight = this.flights.get(requestId)
    if (flight?.phase === 'awaiting-answer')
      this.flights.set(requestId, { phase: 'awaiting-result', checkAt: flight.checkAt })
    this.backoffs.delete(requestId)
    this.pump()
  }

  saved(
    requestId: string,
    chatId: string,
    messageId: string,
    sequence?: string,
  ): SavedSend | undefined {
    const send = this.find(requestId)
    if (!send || !isUnresolved(send)) return undefined
    const recipientId = send.recipientId
    const next = this.sends.map((item) =>
      item.requestId === requestId
        ? advanceSend(item, 'saved', { chatId, messageId, sequence })
        : item,
    )
    this.commit(
      recipientId && !this.directChats.has(recipientId)
        ? this.joinDirectLane(next, recipientId, chatId)
        : next,
    )
    this.settle(send)
    return { chatId, ...(recipientId ? { draftChatId: send.chatId } : {}) }
  }

  resolveDrafts(directChatFor: (recipientId: string) => string | undefined): void {
    let next = this.sends
    const recipients = new Set(
      this.sends.flatMap((send) =>
        send.recipientId && isUnresolved(send) ? [send.recipientId] : [],
      ),
    )
    for (const recipientId of recipients) {
      const chatId = directChatFor(recipientId)
      if (chatId && this.directChats.get(recipientId) !== chatId)
        next = this.joinDirectLane(next, recipientId, chatId)
    }
    if (next === this.sends) return
    this.commit(next)
    this.pump()
  }

  unbindDirect(recipientId: string): void {
    if (!this.directChats.delete(recipientId)) return
    this.commit(
      this.sends.map((send) => {
        if (send.recipientId !== recipientId || !isUnresolved(send) || !send.resolvedChatId)
          return send
        const { resolvedChatId: _, ...unbound } = send
        return unbound
      }),
    )
    this.pump()
  }

  rejected(requestId: string, reason?: string): void {
    const send = this.find(requestId)
    if (!send || !isUnresolved(send)) return
    this.advance(requestId, 'rejected', { reason: reason || 'The message could not be saved.' })
    this.settle(send)
  }

  unknown(requestId: string): void {
    const flight = this.flights.get(requestId)
    if (flight?.phase !== 'awaiting-answer') return
    this.flights.set(requestId, { phase: 'awaiting-result', checkAt: flight.checkAt })
    const cycle = this.cycles.get(requestId)
    if (cycle) cycle.uncertain = true
    this.pump()
  }

  retryable(requestId: string, reason: string): void {
    const send = this.find(requestId)
    if (!send || !isUnresolved(send)) return
    this.flights.delete(requestId)
    this.cycles.delete(requestId)
    this.advance(requestId, 'retryable', { reason })
    this.pump()
  }

  transient(requestId: string): void {
    const send = this.find(requestId)
    if (!send || send.status !== 'sending' || !this.flights.has(requestId)) return
    this.flights.delete(requestId)
    if (!this.cycles.get(requestId)?.uncertain) this.cycles.delete(requestId)
    this.backoffs.set(requestId, backOff(this.backoffs.get(requestId), this.adapters.now()))
    this.pump()
  }

  disconnected(): void {
    this.flights.clear()
    this.cycles.clear()
    for (const send of this.sends) if (isUnresolved(send)) this.unverified.add(send.requestId)
    this.retryIntent += 1
    this.generation += 1
    this.armPacer(Infinity)
    this.armChecker()
  }

  async reconcile(retryUnknown = false): Promise<SavedSend[]> {
    if (retryUnknown) this.retryIntent += 1
    this.pump()
    return (await this.poll()).saved
  }

  async retry(requestId: string): Promise<SavedSend | undefined> {
    const send = this.find(requestId)
    if (!send || send.status !== 'retryable' || !this.adapters.isConnected()) return undefined
    const generation = this.generation
    const result = await this.adapters.status(requestId)
    if (result.status === 'SAVED') {
      if (!result.messageId || !result.chatId)
        throw new Error('Saved status is missing message details')
      return this.saved(requestId, result.chatId, result.messageId, result.sequence ?? undefined)
    }
    if (result.status === 'REJECTED') {
      this.rejected(requestId, result.reason || undefined)
      return undefined
    }
    const current = this.find(requestId)
    if (
      !current ||
      current.status !== 'retryable' ||
      generation !== this.generation ||
      !this.adapters.isConnected()
    )
      return undefined
    this.flights.delete(requestId)
    this.cycles.delete(requestId)
    this.unverified.delete(requestId)
    this.backoffs.delete(requestId)
    this.lane(laneOf(current)).lastDispatchAt = 0
    this.advance(requestId, 'sending', { reason: undefined })
    this.pump()
    return undefined
  }

  forget(chatId: string, recipientId?: string): void {
    const removed = (send: PendingSend) =>
      send.chatId === chatId ||
      send.resolvedChatId === chatId ||
      (recipientId !== undefined && send.recipientId === recipientId && !send.resolvedChatId)
    const gone = this.sends.filter(removed)
    this.commit(this.sends.filter((send) => !removed(send)))
    for (const send of gone) {
      this.flights.delete(send.requestId)
      this.cycles.delete(send.requestId)
      this.unverified.delete(send.requestId)
      this.backoffs.delete(send.requestId)
    }
    for (const [recipient, directChatId] of this.directChats)
      if (directChatId === chatId) this.directChats.delete(recipient)
    this.pump()
  }

  revised(messageId: string): void {
    if (this.sends.some((send) => send.messageId === messageId))
      this.commit(this.sends.filter((send) => send.messageId !== messageId))
  }

  private pump(): void {
    if (this.pumping) {
      this.repump = true
      return
    }
    this.pumping = true
    try {
      do {
        this.repump = false
        this.step()
      } while (this.repump)
    } finally {
      this.pumping = false
    }
    this.armChecker()
  }

  private step(): void {
    if (!this.adapters.isConnected()) return this.armPacer(Infinity)
    const now = this.adapters.now()
    const lanes = sendLanes(this.sends)
    for (const [key, lane] of this.lanes)
      if (!lanes.has(key) && now - lane.lastDispatchAt > CONFIRMATION_CHECK_MS)
        this.lanes.delete(key)
    let answering = 0
    for (const flight of this.flights.values()) if (flight.phase === 'awaiting-answer') answering++
    let next: { send: PendingSend; lane: LaneState } | undefined
    let wakeAt = Infinity
    for (const [key, queue] of lanes) {
      const head = queue[0]
      if (
        this.unverified.has(head.requestId) ||
        queue.some((send) => this.flights.has(send.requestId))
      )
        continue
      if (head.status === 'queued') {
        this.track(head.requestId, now)
        this.flights.set(head.requestId, {
          phase: 'awaiting-result',
          checkAt: now + CONFIRMATION_CHECK_MS,
        })
        continue
      }
      if (head.status !== 'sending') continue
      const cycle = this.cycles.get(head.requestId)
      if (cycle?.uncertain && now >= cycle.deadline) {
        this.expire(head.requestId)
        continue
      }
      const lane = this.lane(key)
      const notBefore = this.backoffs.get(head.requestId)?.notBefore ?? 0
      if (notBefore > now) wakeAt = Math.min(wakeAt, notBefore)
      else if (!next || lane.lastDispatchAt < next.lane.lastDispatchAt) next = { send: head, lane }
    }
    if (next && answering < SEND_WINDOW) {
      if (this.nextSendAt > now) wakeAt = Math.min(wakeAt, this.nextSendAt)
      else {
        this.dispatch(next.send, next.lane, now)
        this.repump = true
        return
      }
    }
    this.armPacer(wakeAt)
  }

  private dispatch(pending: PendingSend, lane: LaneState, now: number): void {
    lane.lastDispatchAt = now
    this.nextSendAt = now + SEND_GAP_MS
    const send = pending.dispatched === false ? { ...pending, dispatched: true } : pending
    if (send !== pending)
      this.commit(this.sends.map((item) => (item.requestId === send.requestId ? send : item)))
    this.track(send.requestId, now)
    this.flights.set(send.requestId, {
      phase: 'awaiting-answer',
      checkAt: now + CONFIRMATION_CHECK_MS,
    })
    try {
      this.adapters.send(send)
      if (!this.adapters.isConnected()) this.disconnected()
    } catch {
      this.disconnected()
    }
  }

  private async confirm(): Promise<void> {
    if (!this.adapters.isConnected()) return
    const now = this.adapters.now()
    const due: string[] = []
    for (const [requestId, flight] of this.flights) {
      if (flight.phase === 'checking' || flight.checkAt > now) continue
      due.push(requestId)
      this.flights.set(requestId, { phase: 'checking' })
      const cycle = this.cycles.get(requestId)
      if (cycle) cycle.uncertain = true
    }
    this.pump()
    if (!due.length) return
    const generation = this.generation
    const { saved, outcome } = await this.poll(due)
    if (saved.length) this.resolved?.(saved)
    if (generation !== this.generation) return
    const later = this.adapters.now()
    for (const requestId of due) {
      if (this.flights.get(requestId)?.phase !== 'checking') continue
      if (later >= (this.cycles.get(requestId)?.deadline ?? 0)) this.expire(requestId)
      else
        this.flights.set(requestId, {
          phase: 'awaiting-result',
          checkAt: later + (outcome === 'busy' ? CONFIRMATION_RECHECK_MS : CONFIRMATION_CHECK_MS),
        })
    }
    this.pump()
  }

  private async poll(requestIds?: string[]): Promise<Poll> {
    const previous = this.reconciliation
    if (previous.phase === 'polling') return { saved: [], outcome: 'busy' }
    const intent = this.retryIntent
    const retry = !requestIds && this.adapters.isConnected() && intent > this.handledRetryIntent
    if (previous.phase === 'backoff' && this.adapters.now() < previous.until) {
      if (retry) this.resendUnverified(intent)
      return { saved: [], outcome: 'failed' }
    }
    this.reconciliation = { phase: 'polling', failures: previous.failures }
    const generation = this.generation
    const saved: SavedSend[] = []
    try {
      const targets = this.sends
        .filter(
          (send) => isUnresolved(send) && (!requestIds || requestIds.includes(send.requestId)),
        )
        .map((send) => send.requestId)
      for (let offset = 0; offset < targets.length; offset += SEND_STATUS_BATCH_SIZE) {
        const batch = targets.slice(offset, offset + SEND_STATUS_BATCH_SIZE)
        const results = await this.adapters.statuses(batch)
        const byId = new Map(results.map((entry) => [entry.requestId, entry.result]))
        for (const requestId of batch) {
          const result = byId.get(requestId)
          if (!result) throw new Error('Send status response is incomplete')
          if (result.status === 'SAVED') {
            if (!result.messageId || !result.chatId)
              throw new Error('Saved status is missing message details')
            const outcome = this.saved(
              requestId,
              result.chatId,
              result.messageId,
              result.sequence ?? undefined,
            )
            if (outcome) saved.push(outcome)
          } else if (result.status === 'REJECTED')
            this.rejected(requestId, result.reason || undefined)
          else if (generation === this.generation) this.unknownResult(requestId, retry)
        }
        this.pump()
      }
      if (retry && this.adapters.isConnected()) this.handledRetryIntent = intent
      this.reconciliation = { phase: 'ready', failures: 0 }
      if (this.adapters.isConnected() && this.retryIntent > this.handledRetryIntent)
        queueMicrotask(() => void this.followUp())
      return { saved, outcome: 'done' }
    } catch {
      const failures = previous.failures + 1
      this.reconciliation = {
        phase: 'backoff',
        failures,
        until: this.adapters.now() + Math.min(30000 * 2 ** (failures - 1), 120000),
      }
      if (this.adapters.isConnected() && this.retryIntent > this.handledRetryIntent)
        this.resendUnverified(this.retryIntent)
      return { saved, outcome: 'failed' }
    }
  }

  private async followUp(): Promise<void> {
    const saved = await this.reconcile()
    if (saved.length) this.resolved?.(saved)
  }

  private unknownResult(requestId: string, retry: boolean): void {
    const send = this.find(requestId)
    if (!send || !isUnresolved(send)) return
    this.unverified.delete(requestId)
    const flight = this.flights.get(requestId)
    if (flight?.phase === 'checking') {
      const cycle = this.cycles.get(requestId)
      if (!cycle || cycle.resends >= CONFIRMATION_RESENDS || this.adapters.now() >= cycle.deadline)
        this.expire(requestId)
      else {
        cycle.resends += 1
        this.flights.delete(requestId)
        this.advance(requestId, 'sending', { reason: undefined })
      }
    } else if (!flight && retry && send.status !== 'sending') {
      this.cycles.delete(requestId)
      this.advance(requestId, 'sending', { reason: undefined })
    }
  }

  private resendUnverified(intent: number): void {
    if (!this.adapters.isConnected()) return
    this.handledRetryIntent = intent
    for (const send of this.sends)
      if (isUnresolved(send) && !this.flights.has(send.requestId))
        this.unknownResult(send.requestId, true)
    this.pump()
  }

  private expire(requestId: string): void {
    this.flights.delete(requestId)
    this.cycles.delete(requestId)
    this.advance(requestId, 'retryable', { reason: PENDING_CONFIRMATION })
  }

  private settle(send: PendingSend): void {
    this.flights.delete(send.requestId)
    this.cycles.delete(send.requestId)
    this.unverified.delete(send.requestId)
    this.backoffs.delete(send.requestId)
    this.pump()
  }

  private track(requestId: string, now: number): void {
    if (!this.cycles.has(requestId))
      this.cycles.set(requestId, {
        resends: 0,
        deadline: now + CONFIRMATION_WINDOW_MS,
        uncertain: false,
      })
  }

  private joinDirectLane(sends: PendingSend[], recipientId: string, chatId: string): PendingSend[] {
    this.directChats.set(recipientId, chatId)
    const moving = (send: PendingSend) =>
      send.recipientId === recipientId && isUnresolved(send) && send.resolvedChatId !== chatId
    const target = this.lane(chatId)
    for (const key of new Set(sends.filter(moving).map(laneOf)))
      target.lastDispatchAt = Math.max(
        target.lastDispatchAt,
        this.lanes.get(key)?.lastDispatchAt ?? 0,
      )
    const next = sends.map((send) => (moving(send) ? { ...send, resolvedChatId: chatId } : send))
    const positions = next.flatMap((send, index) =>
      isUnresolved(send) && laneOf(send) === chatId ? [index] : [],
    )
    const members = positions.map((index) => next[index])
    const ordered = [
      ...members.filter((send) => this.mayBePublished(send)),
      ...members
        .filter((send) => !this.mayBePublished(send))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    ]
    positions.forEach((position, index) => {
      next[position] = ordered[index]
    })
    return next
  }

  private mayBePublished(send: PendingSend): boolean {
    return send.status !== 'sending' || send.dispatched !== false
  }

  private lane(key: string): LaneState {
    let lane = this.lanes.get(key)
    if (!lane) {
      lane = { lastDispatchAt: 0 }
      this.lanes.set(key, lane)
    }
    return lane
  }

  private armPacer(at: number): void {
    this.pacer = this.rearm(this.pacer, at, () => {
      this.pacer = { phase: 'idle' }
      this.pump()
    })
  }

  private armChecker(): void {
    let at = Infinity
    if (this.adapters.isConnected())
      for (const flight of this.flights.values())
        if (flight.phase !== 'checking') at = Math.min(at, flight.checkAt)
    this.checker = this.rearm(this.checker, at, () => {
      this.checker = { phase: 'idle' }
      void this.confirm()
    })
  }

  private rearm(current: Timer, at: number, fire: () => void): Timer {
    if (current.phase === 'armed') {
      if (current.at === at) return current
      clearTimeout(current.timer)
    }
    if (!Number.isFinite(at)) return { phase: 'idle' }
    return { phase: 'armed', at, timer: setTimeout(fire, Math.max(0, at - this.adapters.now())) }
  }

  private find(requestId: string): PendingSend | undefined {
    return this.sends.find((send) => send.requestId === requestId)
  }

  private advance(requestId: string, status: SendState, extra: Partial<PendingSend> = {}): void {
    const previous = this.find(requestId)
    if (!previous || !isUnresolved(previous)) return
    if (
      previous.status === status &&
      Object.keys(extra).every(
        (key) => previous[key as keyof PendingSend] === extra[key as keyof PendingSend],
      )
    )
      return
    const next =
      previous.status === 'queued' && (status === 'retryable' || status === 'sending')
        ? { ...previous, ...extra, status }
        : advanceSend(previous, status, extra)
    if (next === previous) return
    this.commit(this.sends.map((send) => (send.requestId === requestId ? next : send)))
  }

  private commit(sends: PendingSend[]): void {
    this.sends = retainSends(sends)
    writeStoredSends(this.adapters.storage, this.key, this.sends)
    this.adapters.onChange(this.list())
  }
}
