import type { components } from '../../shared/api/generated/schema'
import { queuedPollDelay, reconciliationRetryDelay } from '../../shared/lib/retry'
import { advanceSend, type ForwardSource, type PendingSend, type SendState } from './model'
import {
  backOff,
  dispatchable,
  laneOf,
  SEND_GAP_MS,
  SEND_WINDOW,
  sendBatchOf,
  sendLanes,
  type LaneState,
  type SendBackoff,
} from './sendLanes'
import {
  clearSendSnapshot,
  isUnresolved,
  MAX_UNRESOLVED_SENDS,
  mergeByCreation,
  readSendSnapshot,
  retainSends,
  retire,
  writeSendSnapshot,
  type SendSnapshot,
  type SendStorage,
} from './sendStorage'

export type SendResult = components['schemas']['SendStatusResponse']

export interface SavedSend {
  chatId: string
  draftChatId?: string
}

export type SendQueueRelease = () => void

export interface SendQueueLocks {
  claim(name: string, wait: boolean, signal: AbortSignal): Promise<SendQueueRelease | null>
}

export type SendPersistence = 'durable' | 'memory'

export interface SendRequestAdapters {
  storage?: SendStorage
  queueId: string
  locks?: SendQueueLocks
  subscribe?(listener: (key: string) => void): () => void
  onPersistence?(persistence: SendPersistence): void
  statuses(requestIds: string[]): Promise<{ requestId: string; result: SendResult }[]>
  status(requestId: string): Promise<SendResult>
  send(send: PendingSend): void
  canBatch?(): boolean
  sendBatch?(sends: PendingSend[]): void
  isConnected(): boolean
  createId(): string
  now(): number
  random(): number
  onChange(sends: PendingSend[]): void
}

const CONFIRMATION_CHECK_MS = 10000
const CONFIRMATION_RECHECK_MS = 1000
const CONFIRMATION_WINDOW_MS = 60000
const CONFIRMATION_RESENDS = 3
export const QUEUED_RECOVERY_MS = 120000
const SEND_STATUS_BATCH_SIZE = 100
const PENDING_CONFIRMATION = 'Confirmation is still pending. Try again to check and resend safely.'

type Flight =
  { phase: 'awaiting-answer' | 'awaiting-result'; checkAt: number } | { phase: 'checking' }

interface ConfirmationCycle {
  resends: number
  queuedPolls: number
  deadline: number
  uncertain: boolean
}

type Timer =
  { phase: 'idle' } | { phase: 'armed'; at: number; timer: ReturnType<typeof setTimeout> }

type Reconciliation =
  | { phase: 'ready' | 'polling'; failures: number }
  | { phase: 'backoff'; failures: number; until: number }

type Ownership = 'starting' | 'running' | 'memory' | 'closed'

interface Session {
  abort: AbortController
  waits: Set<string>
  transferRetry?: boolean
}

interface Poll {
  saved: SavedSend[]
  outcome: 'done' | 'busy' | 'failed'
}

function isRecoverable(send: PendingSend): boolean {
  return send.status === 'retryable' || (send.status === 'queued' && send.overdue === true)
}

export class SendRequests {
  resolved?: (saved: SavedSend[]) => void
  private sends: PendingSend[] = []
  private retired: string[] = []
  private readonly legacyImports = new Set<string>()
  private readonly discardedTargets = new Map<string, number>()
  private persisted = new Set<string>()
  private recoverable = new Set<string>()
  private readonly adoptedRequests = new Set<string>()
  private persistence: SendPersistence = 'durable'
  private ownership: Ownership = 'closed'
  private ownQueueReady = false
  private transferLocked = false
  private readonly key: string
  private readonly queuePrefix: string
  private readonly claims = new Map<string, SendQueueRelease>()
  private readonly untransferred = new Set<string>()
  private session?: Session
  private unsubscribe: () => void = () => {}
  private readonly paused = new Set<string>()
  private readonly flights = new Map<string, Flight>()
  private readonly cycles = new Map<string, ConfirmationCycle>()
  private readonly lanes = new Map<string, LaneState>()
  private readonly unverified = new Set<string>()
  private readonly backoffs = new Map<string, SendBackoff>()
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
    private readonly prefix: string,
    private readonly adapters: SendRequestAdapters,
  ) {
    this.queuePrefix = `${prefix}.pending.`
    this.key = `${this.queuePrefix}${adapters.queueId}`
    if (!adapters.locks) this.restoreOwnedQueue(true)
  }

  open(): void {
    if (this.ownership !== 'closed') return
    const session: Session = { abort: new AbortController(), waits: new Set() }
    this.session = session
    if (!this.adapters.locks) {
      this.ownership = 'running'
      this.pump()
      return
    }
    this.ownership = 'starting'
    void this.openOwnedQueue(session)
  }

  private async openOwnedQueue(session: Session): Promise<void> {
    const claimed = await this.claim(session, this.key, true)
    if (this.session !== session) return
    const restored =
      claimed &&
      (await this.withTransferLock(session, () => {
        const hadSnapshot = this.restoreOwnedQueue(true)
        this.ownQueueReady = true
        if (
          hadSnapshot ||
          this.sends.length ||
          this.retired.length ||
          this.legacyImports.size ||
          this.discardedTargets.size
        )
          this.persist()
      }))
    if (this.session !== session) return
    if (!restored) {
      this.claims.get(this.key)?.()
      this.claims.delete(this.key)
      this.restoreOwnedQueue(false)
      this.ownership = 'memory'
      this.setPersistence(this.sends.some(isUnresolved) ? 'memory' : 'durable')
      this.adapters.onChange(this.list())
      this.pump()
      if (this.unverified.size && this.adapters.isConnected()) void this.followUp()
      return
    }
    this.adapters.onChange(this.list())
    this.unsubscribe =
      this.adapters.subscribe?.((key) => {
        if (this.isForeignQueue(key)) this.awaitQueue(key)
      }) ?? (() => {})
    await Promise.all(
      this.adoptableQueues().map(async (key) => {
        const adopted = await this.claim(session, key, false, () => this.adopt(key))
        if (!adopted && this.session === session) this.awaitQueue(key)
      }),
    )
    if (this.session !== session) return
    this.ownership = 'running'
    this.pump()
    if (this.unverified.size && this.adapters.isConnected()) void this.followUp()
  }

  private restoreOwnedQueue(claimed: boolean): boolean {
    const storage = this.adapters.storage
    const snapshot = claimed && storage ? readSendSnapshot(storage, this.key) : null
    const foreign = claimed && this.adapters.locks ? this.foreignSnapshots() : []
    const retired = this.discardEvidence(snapshot ? [snapshot, ...foreign] : foreign)
    const retained = this.sends.filter(
      (send) => !this.recoverable.has(send.requestId) && !this.isDiscarded(send, retired),
    )
    const retainedIds = new Set(retained.map((send) => send.requestId))
    const stored = (snapshot?.sends ?? []).filter(
      (send) => !retainedIds.has(send.requestId) && !this.isDiscarded(send, retired),
    )
    const locallyImported = [...this.legacyImports].filter((id) => retainedIds.has(id))
    this.legacyImports.clear()
    for (const id of snapshot?.legacyImports ?? []) this.legacyImports.add(id)
    for (const id of locallyImported) this.legacyImports.add(id)
    this.retired = retire(snapshot?.retired ?? [], this.retired)
    this.recoverable = new Set(stored.map((send) => send.requestId))
    this.sends = mergeByCreation(stored, retained)
    this.persisted = new Set(
      this.sends.filter((send) => send.status !== 'saved').map((send) => send.requestId),
    )
    for (const id of this.unverified) if (!retainedIds.has(id)) this.unverified.delete(id)
    for (const send of stored) if (isUnresolved(send)) this.unverified.add(send.requestId)
    return snapshot !== null
  }

  close(): void {
    if (this.ownership === 'closed') return
    const destinationSaved = this.retryPersistence(false)
    const sources = destinationSaved ? [...this.untransferred] : []
    const releases = [...this.claims.values()]
    this.ownQueueReady = false
    this.ownership = 'closed'
    this.session?.abort.abort()
    this.session = undefined
    this.unsubscribe()
    this.unsubscribe = () => {}
    this.claims.clear()
    this.untransferred.clear()
    if (sources.length) void this.finishTransferOnClose(sources, releases)
    else for (const release of releases) release()
    this.reconciliation = { phase: 'ready', failures: 0 }
    this.disconnected()
  }

  flushPersistence(): void {
    this.retryPersistence(false)
  }

  pause(chatId: string): void {
    this.paused.add(chatId)
  }

  resume(chatId: string): void {
    if (this.paused.delete(chatId)) this.pump()
  }

  persistenceState(): SendPersistence {
    return this.persistence
  }

  private isForeignQueue(key: string): boolean {
    return (
      key.startsWith(this.queuePrefix) &&
      key !== this.key &&
      !key.slice(this.queuePrefix.length).includes('.')
    )
  }

  private foreignQueues(): string[] {
    return this.adapters.storage?.keys().filter((key) => this.isForeignQueue(key)) ?? []
  }

  private foreignSnapshots(exclude?: string): SendSnapshot[] {
    const storage = this.adapters.storage
    if (!storage) return []
    return this.foreignQueues()
      .filter((key) => key !== exclude)
      .map((key) => readSendSnapshot(storage, key))
      .filter((snapshot) => snapshot !== null)
  }

  private discardEvidence(snapshots: SendSnapshot[]): Set<string> {
    const retired = new Set(this.retired)
    for (const snapshot of snapshots) {
      for (const id of snapshot.retired) retired.add(id)
      for (const [target, cutoff] of snapshot.discardedTargets)
        this.discardedTargets.set(target, Math.max(this.discardedTargets.get(target) ?? 0, cutoff))
    }
    return retired
  }

  private isDiscarded(send: PendingSend, retired: Set<string>): boolean {
    return (
      retired.has(send.requestId) ||
      Date.parse(send.createdAt) < (this.discardedTargets.get(send.chatId) ?? -1)
    )
  }

  private adoptableQueues(): string[] {
    return [`${this.prefix}.pending`, ...this.foreignQueues()]
  }

  private async claim(
    session: Session,
    key: string,
    wait: boolean,
    owned?: () => void,
  ): Promise<boolean> {
    const release = await this.adapters
      .locks!.claim(key, wait, session.abort.signal)
      .catch(() => null)
    if (!release) return false
    if (this.session !== session) {
      release()
      return true
    }
    if (key === this.key) {
      this.claims.set(key, release)
      return true
    }
    try {
      return owned ? await this.withTransferLock(session, owned) : true
    } finally {
      if (this.untransferred.has(key)) this.claims.set(key, release)
      else release()
    }
  }

  private async withTransferLock(session: Session, transfer: () => void): Promise<boolean> {
    const release = await this.claimTransferLock(session.abort.signal)
    if (!release) return false
    try {
      if (this.session !== session) return false
      this.transferLocked = true
      transfer()
      return true
    } finally {
      this.transferLocked = false
      release()
    }
  }

  private claimTransferLock(signal: AbortSignal): Promise<SendQueueRelease | null> {
    return this.adapters
      .locks!.claim(`${this.queuePrefix}transfer.lock`, true, signal)
      .catch(() => null)
  }

  private async finishTransferOnClose(
    sources: string[],
    releases: SendQueueRelease[],
  ): Promise<void> {
    const storage = this.adapters.storage!
    const releaseTransfer = await this.claimTransferLock(new AbortController().signal)
    try {
      if (releaseTransfer) for (const key of sources) clearSendSnapshot(storage, key)
    } finally {
      releaseTransfer?.()
      for (const release of releases) release()
    }
  }

  private awaitQueue(key: string): void {
    const session = this.session
    if (!this.adapters.locks || !session || session.waits.has(key)) return
    session.waits.add(key)
    void this.claim(session, key, true, () => {
      this.adopt(key)
      if (this.ownership === 'running') {
        this.pump()
        if (this.adapters.isConnected()) void this.followUp()
      }
    }).finally(() => session.waits.delete(key))
  }

  private adopt(key: string): void {
    const storage = this.adapters.storage
    if (!storage) return
    const snapshot = readSendSnapshot(storage, key)
    if (!snapshot) return
    const foreign = this.foreignSnapshots(key)
    const retired = this.discardEvidence([snapshot, ...foreign])
    const known = new Set([
      ...this.sends.map((send) => send.requestId),
      ...this.retired,
      ...this.legacyImports,
    ])
    for (const live of foreign) {
      for (const send of live.sends) known.add(send.requestId)
      for (const requestId of live.legacyImports) known.add(requestId)
    }
    const adopted = snapshot.sends.filter(
      (send) => !known.has(send.requestId) && !this.isDiscarded(send, retired),
    )
    const discarded = [...snapshot.sends, ...this.sends].filter((send) =>
      this.isDiscarded(send, retired),
    )
    for (const send of adopted) {
      this.adoptedRequests.add(send.requestId)
      this.recoverable.add(send.requestId)
      if (isUnresolved(send)) this.unverified.add(send.requestId)
    }
    if (key === `${this.prefix}.pending`) {
      const adoptedIds = new Set(adopted.map((send) => send.requestId))
      for (const id of snapshot.legacyImports) if (adoptedIds.has(id)) this.legacyImports.add(id)
    } else {
      for (const id of snapshot.legacyImports) this.legacyImports.add(id)
    }
    this.retired = retire(this.retired, snapshot.retired)
    this.untransferred.add(key)
    this.commit(
      mergeByCreation(
        this.sends.filter((send) => !this.isDiscarded(send, retired)),
        adopted,
      ),
    )
    if (discarded.length && this.persistence === 'memory') this.eraseDiscardedSnapshot(discarded)
  }

  list(): PendingSend[] {
    return [...this.sends]
  }

  start(
    chatId: string,
    body: string,
    replyToMessageId?: string,
    forward?: ForwardSource,
    peerId?: string,
  ): { ok: boolean; error?: string } {
    if (this.ownership === 'closed') return { ok: false }
    const trimmed = forward ? body : body.trim()
    if (!trimmed.trim() || [...trimmed].length > 4000) return { ok: false }
    if (forward && (replyToMessageId || chatId.startsWith('draft:'))) return { ok: false }
    if (this.sends.filter(isUnresolved).length >= MAX_UNRESOLVED_SENDS) return { ok: false }
    const recipientId = chatId.startsWith('draft:') ? chatId.slice(6) : undefined
    const send: PendingSend = {
      chatId,
      recipientId,
      lane:
        recipientId || peerId
          ? `direct:${recipientId ?? peerId}`
          : ([...this.sends].reverse().find((item) => item.chatId === chatId && item.lane)?.lane ??
            chatId),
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
    }
    const sends =
      !recipientId && peerId
        ? this.sends.map((item) =>
            item.chatId === chatId && item.lane === chatId && isUnresolved(item)
              ? { ...item, lane: send.lane }
              : item,
          )
        : this.sends
    this.commit([...sends, send])
    this.pump()
    return { ok: true }
  }

  queued(requestId: string): void {
    const send = this.find(requestId)
    if (!send || !isUnresolved(send)) return
    this.advance(requestId, 'queued', { queuedAt: send.queuedAt ?? this.adapters.now() })
    if (this.flights.get(requestId)?.phase === 'awaiting-answer')
      this.flights.set(requestId, {
        phase: 'awaiting-result',
        checkAt: this.adapters.now() + this.queuedPollDelay(requestId),
      })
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
    this.advance(requestId, 'saved', { chatId, messageId, sequence })
    this.settle(send)
    return { chatId, ...(send.recipientId ? { draftChatId: send.chatId } : {}) }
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
    if (send.status === 'queued') {
      if (!this.flights.has(requestId))
        this.flights.set(requestId, {
          phase: 'awaiting-result',
          checkAt: this.adapters.now() + this.queuedPollDelay(requestId),
        })
      this.pump()
      return
    }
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
    this.backoffs.set(
      requestId,
      backOff(this.backoffs.get(requestId), this.adapters.now(), this.adapters.random),
    )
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
    const session = this.session
    if (!session || this.ownership === 'starting') return []
    this.retryPersistence()
    if (retryUnknown) this.retryIntent += 1
    this.pump()
    const { saved } = await this.poll()
    return this.session === session ? saved : []
  }

  async retry(requestId: string): Promise<SavedSend | undefined> {
    const session = this.session
    const send = this.find(requestId)
    if (
      !session ||
      this.ownership === 'starting' ||
      !send ||
      !isRecoverable(send) ||
      !this.adapters.isConnected()
    )
      return undefined
    const generation = this.generation
    const result = await this.adapters.status(requestId).catch((cause: unknown) => {
      if (this.session === session) throw cause
    })
    if (this.session !== session || !result) return undefined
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
      !isRecoverable(current) ||
      generation !== this.generation ||
      !this.adapters.isConnected()
    )
      return undefined
    if (current.status === 'queued') {
      this.republish(current)
      return undefined
    }
    this.flights.delete(requestId)
    this.cycles.delete(requestId)
    this.unverified.delete(requestId)
    this.backoffs.delete(requestId)
    this.lane(laneOf(current)).lastDispatchAt = 0
    this.advance(requestId, 'sending', { reason: undefined, overdue: undefined })
    this.pump()
    return undefined
  }

  forget(chatId: string, recipientId?: string, readAt?: number): void {
    if (this.ownership === 'closed') return
    const cutoff = readAt ?? this.adapters.now()
    for (const target of recipientId === undefined ? [chatId] : [chatId, `draft:${recipientId}`])
      this.discardedTargets.set(target, Math.max(this.discardedTargets.get(target) ?? 0, cutoff))
    const removed = (send: PendingSend) =>
      (send.chatId === chatId || (recipientId !== undefined && send.recipientId === recipientId)) &&
      (readAt === undefined ||
        !this.adoptedRequests.has(send.requestId) ||
        Date.parse(send.createdAt) < readAt)
    const gone = this.sends.filter(removed)
    this.paused.delete(chatId)
    this.commit(this.sends.filter((send) => !removed(send)))
    if (gone.length && this.persistence === 'memory') this.eraseDiscardedSnapshot(gone)
    for (const send of gone) {
      this.flights.delete(send.requestId)
      this.cycles.delete(send.requestId)
      this.unverified.delete(send.requestId)
      this.backoffs.delete(send.requestId)
    }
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
    if (this.ownership !== 'running' && this.ownership !== 'memory') return
    this.markOverdue(this.adapters.now())
    if (!this.adapters.isConnected()) return this.armPacer(Infinity)
    const now = this.adapters.now()
    const lanes = sendLanes(dispatchable(this.sends))
    for (const [key, lane] of this.lanes)
      if (!lanes.has(key) && now - lane.lastDispatchAt > CONFIRMATION_CHECK_MS)
        this.lanes.delete(key)
    let answering = 0
    for (const queue of lanes.values())
      if (queue.some((send) => this.flights.get(send.requestId)?.phase === 'awaiting-answer'))
        answering++
    const batching = this.adapters.canBatch?.() === true && this.adapters.sendBatch !== undefined
    let next: { batch: PendingSend[]; lane: LaneState } | undefined
    let wakeAt = Infinity
    for (const [key, queue] of lanes) {
      const head = queue[0]
      if (
        queue.some((send) => this.paused.has(send.chatId)) ||
        this.unverified.has(head.requestId) ||
        queue.some((send) => this.flights.has(send.requestId))
      )
        continue
      if (head.status === 'queued') {
        this.track(head.requestId, now)
        if (head.queuedAt === undefined) this.advance(head.requestId, 'queued', { queuedAt: now })
        this.flights.set(head.requestId, {
          phase: 'awaiting-result',
          checkAt: now + this.queuedPollDelay(head.requestId),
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
      else if (!next || lane.lastDispatchAt < next.lane.lastDispatchAt)
        next = {
          batch: batching ? sendBatchOf(queue, (send) => this.sendable(send, now)) : [head],
          lane,
        }
    }
    if (next && answering < SEND_WINDOW) {
      if (this.nextSendAt > now) wakeAt = Math.min(wakeAt, this.nextSendAt)
      else {
        this.dispatch(next.batch, next.lane, now)
        this.repump = true
        return
      }
    }
    this.armPacer(wakeAt)
  }

  private sendable(send: PendingSend, now: number): boolean {
    const cycle = this.cycles.get(send.requestId)
    return (
      !this.unverified.has(send.requestId) &&
      !this.flights.has(send.requestId) &&
      !(cycle?.uncertain && now >= cycle.deadline)
    )
  }

  private dispatch(batch: PendingSend[], lane: LaneState, now: number): void {
    lane.lastDispatchAt = now
    this.nextSendAt = now + SEND_GAP_MS
    for (const send of batch) {
      this.track(send.requestId, now)
      this.flights.set(send.requestId, {
        phase: 'awaiting-answer',
        checkAt: now + CONFIRMATION_CHECK_MS,
      })
    }
    try {
      if (batch.length > 1 && this.adapters.sendBatch) this.adapters.sendBatch(batch)
      else this.adapters.send(batch[0])
      if (!this.adapters.isConnected()) this.disconnected()
    } catch {
      this.disconnected()
    }
  }

  private async confirm(): Promise<void> {
    const session = this.session
    this.markOverdue(this.adapters.now())
    if (!session || !this.adapters.isConnected()) {
      this.armChecker()
      return
    }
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
    if (this.session !== session) return
    if (saved.length) this.resolved?.(saved)
    if (generation !== this.generation) return
    const later = this.adapters.now()
    for (const requestId of due) {
      if (this.flights.get(requestId)?.phase !== 'checking') continue
      if (this.find(requestId)?.status === 'queued') {
        const cycle = this.cycles.get(requestId)
        if (cycle && outcome !== 'busy') cycle.queuedPolls += 1
        this.flights.set(requestId, {
          phase: 'awaiting-result',
          checkAt:
            later +
            (outcome === 'busy' ? CONFIRMATION_RECHECK_MS : this.queuedPollDelay(requestId)),
        })
      } else if (later >= (this.cycles.get(requestId)?.deadline ?? 0)) this.expire(requestId)
      else
        this.flights.set(requestId, {
          phase: 'awaiting-result',
          checkAt: later + (outcome === 'busy' ? CONFIRMATION_RECHECK_MS : CONFIRMATION_CHECK_MS),
        })
    }
    this.pump()
  }

  private async poll(requestIds?: string[]): Promise<Poll> {
    const session = this.session
    if (!session) return { saved: [], outcome: 'done' }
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
        if (this.session !== session) return { saved: [], outcome: 'done' }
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
        queueMicrotask(() => {
          if (this.session === session) void this.followUp()
        })
      return { saved, outcome: 'done' }
    } catch {
      if (this.session !== session) return { saved: [], outcome: 'done' }
      const failures = previous.failures + 1
      this.reconciliation = {
        phase: 'backoff',
        failures,
        until: this.adapters.now() + reconciliationRetryDelay(failures, this.adapters.random),
      }
      if (this.adapters.isConnected() && this.retryIntent > this.handledRetryIntent)
        this.resendUnverified(this.retryIntent)
      return { saved, outcome: 'failed' }
    }
  }

  private async followUp(): Promise<void> {
    const session = this.session
    const saved = await this.reconcile()
    if (this.session === session && saved.length) this.resolved?.(saved)
  }

  private unknownResult(requestId: string, retry: boolean): void {
    const send = this.find(requestId)
    if (!send || !isUnresolved(send)) return
    this.unverified.delete(requestId)
    if (send.status === 'queued') return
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

  private queuedPollDelay(requestId: string): number {
    return queuedPollDelay(this.cycles.get(requestId)?.queuedPolls ?? 0, this.adapters.random)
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

  private markOverdue(now: number): void {
    for (const send of this.sends)
      if (
        send.status === 'queued' &&
        !send.overdue &&
        send.queuedAt !== undefined &&
        now - send.queuedAt >= QUEUED_RECOVERY_MS
      )
        this.advance(send.requestId, 'queued', { overdue: true })
  }

  private republish(target: PendingSend): void {
    if (this.paused.has(target.chatId)) return
    const key = laneOf(target)
    const queue = sendLanes(dispatchable(this.sends)).get(key) ?? [target]
    const through = queue.findIndex((send) => send.requestId === target.requestId)
    const batch = queue
      .slice(0, through < 0 ? 0 : through + 1)
      .filter((send) => send.status === 'queued')
    if (!batch.some((send) => send.requestId === target.requestId)) batch.push(target)
    const now = this.adapters.now()
    for (const send of batch) {
      this.track(send.requestId, now)
      this.unverified.delete(send.requestId)
      this.backoffs.delete(send.requestId)
      this.advance(send.requestId, 'queued', { overdue: undefined, queuedAt: now })
      this.flights.set(send.requestId, {
        phase: 'awaiting-result',
        checkAt: now + this.queuedPollDelay(send.requestId),
      })
    }
    this.lane(key).lastDispatchAt = now
    const current = batch.map((send) => this.find(send.requestId) ?? send)
    try {
      for (const send of current) this.adapters.send(send)
      if (!this.adapters.isConnected()) this.disconnected()
    } catch {
      this.disconnected()
    }
    this.pump()
  }

  private track(requestId: string, now: number): void {
    if (!this.cycles.has(requestId))
      this.cycles.set(requestId, {
        resends: 0,
        queuedPolls: 0,
        deadline: now + CONFIRMATION_WINDOW_MS,
        uncertain: false,
      })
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
    if (this.ownership === 'closed') {
      this.checker = this.rearm(this.checker, at, () => undefined)
      return
    }
    if (this.adapters.isConnected())
      for (const flight of this.flights.values())
        if (flight.phase !== 'checking') at = Math.min(at, flight.checkAt)
    for (const send of this.sends)
      if (send.status === 'queued' && !send.overdue && send.queuedAt !== undefined)
        at = Math.min(at, send.queuedAt + QUEUED_RECOVERY_MS)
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
    if (this.ownership === 'closed') return
    this.sends = retainSends(sends)
    const stored = new Set(
      this.sends.filter((send) => send.status !== 'saved').map((send) => send.requestId),
    )
    this.retired = retire(
      this.retired,
      [...this.persisted].filter((requestId) => !stored.has(requestId)),
    )
    this.persisted = stored
    for (const id of this.adoptedRequests) if (!stored.has(id)) this.adoptedRequests.delete(id)
    if (!this.adapters.locks || this.ownQueueReady) this.persist()
    else this.setPersistence(this.sends.some(isUnresolved) ? 'memory' : 'durable')
    this.adapters.onChange(this.list())
  }

  private persist(cleanup = true): boolean {
    const storage = this.adapters.storage
    const durable = storage
      ? writeSendSnapshot(storage, this.key, {
          sends: this.sends,
          retired: this.retired,
          legacyImports: [...this.legacyImports],
          discardedTargets: [...this.discardedTargets],
        })
      : !this.sends.some(isUnresolved)
    if (durable && storage) {
      this.recoverable = new Set(this.persisted)
      if (cleanup && this.transferLocked) this.releaseTransferred(storage)
      else if (cleanup && this.untransferred.size) {
        const session = this.session
        if (session && !session.transferRetry) {
          session.transferRetry = true
          void this.withTransferLock(session, () => this.persist()).finally(() => {
            session.transferRetry = false
          })
        }
      }
    }
    this.setPersistence(durable && !this.untransferred.size ? 'durable' : 'memory')
    return durable
  }

  private retryPersistence(cleanup = true): boolean {
    if (
      this.persistence === 'memory' &&
      this.adapters.storage &&
      (!this.adapters.locks || this.ownQueueReady)
    )
      return this.persist(cleanup)
    return false
  }

  private eraseDiscardedSnapshot(discarded: PendingSend[]): void {
    const storage = this.adapters.storage
    if (!storage || (this.adapters.locks && !this.ownQueueReady)) return
    const discardedIds = new Set(discarded.map((send) => send.requestId))
    for (const key of [this.key, ...this.untransferred]) {
      const snapshot = readSendSnapshot(storage, key)
      if (!snapshot) continue
      const sends = snapshot.sends.filter((send) => !discardedIds.has(send.requestId))
      if (sends.length !== snapshot.sends.length) {
        if (
          !sends.length &&
          !snapshot.retired.length &&
          !snapshot.legacyImports.length &&
          !snapshot.discardedTargets.length
        )
          clearSendSnapshot(storage, key)
        else writeSendSnapshot(storage, key, { ...snapshot, sends })
      }
    }
  }

  private setPersistence(persistence: SendPersistence): void {
    if (persistence !== this.persistence) {
      this.persistence = persistence
      this.adapters.onPersistence?.(persistence)
    }
  }

  private releaseTransferred(storage: SendStorage): void {
    for (const key of this.untransferred) {
      if (!clearSendSnapshot(storage, key)) continue
      this.claims.get(key)?.()
      this.claims.delete(key)
      this.untransferred.delete(key)
    }
  }
}
