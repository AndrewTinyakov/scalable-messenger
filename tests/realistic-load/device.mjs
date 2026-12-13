import timers from 'node:timers/promises';
import { MAX_PRESENCE_TARGETS, validDateTime } from '../features-load/presence.mjs';
import { ulid } from '../support/fixtures.mjs';
import { retryableSendErrors, transientSendErrors } from './send-recovery.mjs';
import { checkSendStatuses, sendTiming } from './send-timings.mjs';
import { check, clientCommands, Fault, greater, isId, isSeq, join, query, Socket } from './transport.mjs';
import { FrameType } from '../support/generated/socket-vocabulary.mjs';
import { SidebarRepairs } from './sidebar-repairs.mjs';
import { assignRandom, reconnectDelay, seededRandom, settleDelay } from './client-retry.mjs';

const LINGER_MS = 120_000;
const LINGER_MAX = 3;
const LINGER_RATE_WINDOW_MS = 10_000;
const LINGER_MAX_RATE = 3;
const STATE_CHECK_MS = 60_000;
const LIVE_ONLINE_COUNT_MAX_MEMBERS = 200;
const PRESENCE_RETRY_MS = 3000;
const PRESENCE_RETRY_MAX_MS = 48_000;
const PRESENCE_RETRY_QUIET_MS = 60_000;
const GROUP_SUBSCRIBE_RETRIES = 3;
const retriedWatchErrors = new Set(['RATE_LIMITED', 'DEPENDENCY_UNAVAILABLE']);
const watchRetryCounters = { [FrameType.WATCH_PRESENCE]: 'presence.watchRetries', [FrameType.WATCH_ONLINE_COUNT]: 'presence.onlineCountRetries' };
const idleWatchRetry = () => ({ timer: null, queued: false, socket: null, wait: 0, delay: PRESENCE_RETRY_MS, failedAt: -Infinity });
const idleWatchRetries = () => ({ [FrameType.WATCH_PRESENCE]: idleWatchRetry(), [FrameType.WATCH_ONLINE_COUNT]: idleWatchRetry() });
const statusCodes = new Set(['INVALID_FRAME', 'RATE_LIMITED', 'ROOM_LIMIT', 'UNAUTHORIZED', 'DEPENDENCY_UNAVAILABLE', 'PUBLISH_UNKNOWN', 'PUBLISH_FAILED']);
const rejections = new Set(['NOT_A_MEMBER', 'CHAT_NOT_FOUND', 'RECIPIENT_NOT_FOUND', 'INVALID_RECIPIENT', 'EMPTY_BODY',
  'BODY_TOO_LONG', 'REQUEST_ID_CONFLICT', 'PROCESSING_FAILED', 'INVALID_REPLY_TARGET', 'INVALID_FORWARD_SOURCE']);
export const pageSize = 50;
export const chatPath = id => '/chats/' + id;
const latestChatId = channel => /^group:([0-7][0-9A-HJKMNP-TV-Z]{25}):latest$/.exec(channel)?.[1];
const validLatestData = data => Object.keys(data).length === 2 || Object.keys(data).length === 7 &&
  isId(data.messageId) && isId(data.senderId) && typeof data.senderUsername === 'string' &&
  /^[a-z0-9_]{3,40}$/.test(data.senderUsername) && validDateTime(data.createdAt) &&
  typeof data.preview === 'string' && data.preview.length > 0 && [...data.preview].length <= 160;

export function orderedMessages(page, id, ordered = true) {
  check(Array.isArray(page?.messages) && page.messages.length <= 100);
  let last = '0';
  const ids = new Set();
  for (const message of page.messages) {
    check(message.chatId === id && isId(message.id) && isId(message.senderId) &&
      isSeq(message.sequence) && (!ordered || greater(message.sequence, last)) && isSeq(message.messageVersion) && !ids.has(message.id), 'invalidMessagePage');
    ids.add(message.id);
    last = message.sequence;
  }
  return page.messages;
}

function mergeMessages(before, after) {
  const unique = new Map(before.map(message => [message.id, message]));
  for (const message of after) unique.set(message.id, message);
  return [...unique.values()].sort((a, b) => greater(a.sequence, b.sequence) ? 1 : -1).slice(-150);
}

const windowOwner = view => Math.max(view.changesSelection, view.installedWindow?.selection ?? -1);
const recoveryState = (selection, view) => ({ selection, installation: view.installedWindow, remainingPages: 20, window: null, hasMore: false });

export class Device {
  pendingSends = new Set();
  sendLifetime = new AbortController();
  liveRefreshLifetime = new AbortController();
  connectionWaiters = new Set();
  connectionObservers = new Set();
  pendingConnectionChanges = 0;
  openingConnection = null;
  socket = null;
  selected = null;
  forwardSelection = null;
  navigation = 0;
  foreground = true;
  directory = [];
  views = new Map();
  roomCursors = new Map();
  summaries = new Map();
  estimates = new Map();
  fences = new Map();
  lingering = new Map();
  confirmedStreams = new Set();
  watchedChannels = null;
  watchRequest = null;
  attemptedChannels = null;
  watchRetry = null;
  watchRetries = 0;
  presenceRetry = null;
  presenceRetryDelay = PRESENCE_RETRY_MS;
  lastPresenceErrorAt = -Infinity;
  presenceWatchRetries = idleWatchRetries();
  connection = 0;
  selection = 0;
  selectionEndedAt = new Map();

  endSelection() {
    if (this.groupSubscription?.waiting) this.subscriptionOwnerUnknown = true;
    this.clearGroupSubscription();
    const endedAt = performance.now();
    this.traceRead(null, 'selectionEnded', undefined, endedAt);
    this.selectionEndedAt.set(this.selection, endedAt);
    if (this.selectionEndedAt.size > 64) this.selectionEndedAt.delete(this.selectionEndedAt.keys().next().value);
    this.selection++;
  }

  stayedSelected(selection, since) {
    const ended = selection === this.selection ? performance.now() : this.selectionEndedAt.get(selection) ?? since;
    return ended - since;
  }
  subscribedTo = null;
  groupSubscription = null;
  subscriptionOwnerUnknown = false;
  refreshes = new Map();
  watch = new Map();
  phase = 'closed';
  connectionWork = Promise.resolve();
  sessionWork = Promise.resolve();
  connectionRevision = 0;
  connectionRecovery = new AbortController();
  appRevision = 0;
  rosterRevision = 0;
  dirtyRosters = new WeakSet();

  constructor(state, credentials, actor, watchPace = { nextAt: 0 }, index = 0) {
    Object.assign(this, { state, credentials, actor, watchPace });
    this.random = assignRandom(credentials, seededRandom(state.plan?.seed ?? 0, actor, index));
    if (state.http?.options?.sidebarRepair !== 'historical') this.sidebarRepairs = new SidebarRepairs(this);
  }

  get connected() { return this.socket?.opened && !this.socket.signal?.aborted && this.socket.ws.readyState === WebSocket.OPEN; }
  get plannedChat() { return this.forwardSelection?.destination ?? this.selected; }

  get(path, args) {
    return this.state.http.request(this.credentials, args ? query(path, args) : path);
  }

  change(path, method, body) {
    return this.state.http.request(this.credentials, path, method, body);
  }

  traceRead(id, kind, fields, at) {
    if (this.state.acceptingEvents !== false) this.state.readTimelines?.event(this, id, kind, fields, at);
  }

  recheckReads(id) {
    const signal = this.liveRefreshLifetime.signal;
    if (signal.aborted) return;
    const view = this.view(id);
    view.readOwed = this.selection;
    if (view.readCheck) return view.readCheck;
    const owed = () => !signal.aborted && view.readOwed === this.selection && this.selected?.id === id;
    view.readCheck = this.backgroundTask('live.state/' + id, async () => {
      while (owed()) {
        const selection = view.readOwed;
        view.readOwed = null;
        try {
          await this.sync(id, { primary: true });
          view.readFailures = 0;
        } catch (error) {
          if (signal.aborted && error.code === 'http401') return;
          this.state.metrics.failure('live', error);
          if (++view.readFailures < 3 && view.readOwed === null) view.readOwed = selection;
          break;
        }
      }
    }).finally(() => {
      view.readCheck = null;
      if (owed() && !view.readRetry) {
        view.readRetry = setTimeout(() => {
          view.readRetry = null;
          if (owed()) this.recheckReads(id);
        }, 250);
        view.readRetry.unref?.();
      }
    });
    return view.readCheck;
  }

  backgroundTask(key, task) {
    if (this.refreshes.has(key)) return this.refreshes.get(key);
    if (this.state.background.size >= 256 * this.state.capacity) {
      this.state.metrics.failure(key.split('/')[0], new Fault('backgroundCapacity'));
      return Promise.resolve();
    }
    const work = Promise.resolve().then(task).catch(error => this.state.metrics.failure(key.split('/')[0], error)).finally(() => {
      this.refreshes.delete(key);
      this.state.background.delete(work);
    });
    this.refreshes.set(key, work);
    this.state.background.add(work);
    return work;
  }

  async refreshDirectory() {
    const revision = this.sidebarRepairs?.begin();
    const result = await this.get('/chats', { limit: 100 });
    check(Array.isArray(result?.chats) && result.chats.length <= 100 && result.chats.every(chat => isId(chat.id)));
    if (this.sidebarRepairs) {
      if (!this.sidebarRepairs.installDirectory(result.chats, revision)) return this.directory;
    } else this.directory = result.chats;
    if (this.phase === 'open') {
      this.refreshPresence();
      this.sidebar();
    }
    return this.directory;
  }

  refreshDirectoryLater() {
    if (this.sidebarRepairs) this.sidebarRepairs.refreshDirectoryLater();
    else this.backgroundTask('sidebar.directory', () => this.refreshDirectory());
  }

  summaryLater(id, jitter, sequence = null) {
    if (this.sidebarRepairs) {
      this.sidebarRepairs.queue(id, jitter, sequence);
      return;
    }
    const queued = this.summaries.get(id);
    if (queued === undefined && this.summaries.size >= 100) return;
    if (queued === undefined) this.summaries.set(id, sequence);
    else if (queued === null || sequence === null) this.summaries.set(id, null);
    else if (greater(sequence, queued)) this.summaries.set(id, sequence);
    this.backgroundTask('sidebar.summary', async () => {
      while (this.summaries.size && this.phase !== 'closed') {
        await timers.setTimeout(jitter ? 700 + this.actor % 1300 : 500, undefined, { signal: this.state.signal });
        const batch = [...this.summaries].slice(0, 10);
        for (const [chat] of batch) this.summaries.delete(chat);
        await join(batch.map(async ([chat, wanted]) => {
          const row = this.directory.find(item => item.id === chat);
          if (wanted !== null && row && !greater(wanted, row.lastSequence)) return;
          try {
            this.state.metrics.count('sidebar.summaryFetched');
            this.replaceRow({ ...await this.get(chatPath(chat)), unreadEstimated: undefined });
          } catch (error) {
            this.state.metrics.failure('sidebar.summary', error);
          }
        }));
      }
    });
  }

  estimateLater(id) {
    this.cancelEstimate(id);
    this.estimates.set(id, setTimeout(() => {
      this.estimates.delete(id);
      if (this.phase === 'closed') return;
      if (this.sidebarRepairs) this.refreshEstimate(id);
      else this.summaryLater(id, false);
    }, 5000));
  }

  cancelEstimate(id) {
    clearTimeout(this.estimates.get(id));
    this.estimates.delete(id);
  }

  refreshEstimate(id) {
    const repairs = this.sidebarRepairs;
    const revision = repairs.begin();
    const connection = this.connectionRevision;
    this.backgroundTask('sidebar.estimate/' + id + '/' + revision, async () => {
      if (repairs.closed || !repairs.row(id)?.unreadEstimated) return;
      this.state.metrics.count('sidebar.estimateFetched');
      try {
        const result = await this.get(chatPath(id));
        check(result?.id === id && isSeq(result.lastSequence), 'invalidChat');
        if (connection === this.connectionRevision) repairs.installSummary(result, revision);
      } catch (error) {
        if (connection === this.connectionRevision && repairs.canInstall(repairs.row(id), revision)) throw error;
      }
    });
  }

  replaceRow(chat, revision) {
    check(isId(chat?.id) && isSeq(chat.lastSequence), 'invalidChat');
    this.directory = this.directory.map(row => {
      if (row.id !== chat.id) return row;
      const updated = { ...row, ...chat };
      return this.sidebarRepairs?.mark(updated, revision) ?? updated;
    });
  }

  applyActivity(id, sequence, message, skipped) {
    const row = this.directory.find(item => item.id === id);
    if (!row || !greater(sequence, row.lastSequence)) return true;
    const fence = this.fences.get(id);
    if (fence !== undefined && !greater(sequence, fence)) return false;
    const continuous = BigInt(row.lastSequence) + 1n === BigInt(sequence);
    if (skipped === undefined && !continuous) return false;
    const fromOther = message.senderId !== this.credentials.userId;
    const unread = row.unreadCount ?? 0;
    const estimated = Boolean(row.unreadEstimated) || (skipped ?? 0) > 0 || (skipped !== undefined && !continuous);
    const counted = row.unreadCountCapped && !estimated ? unread : unread + (fromOther ? 1 : 0) + (skipped ?? 0);
    if (!estimated && fromOther && !row.unreadCountCapped && counted >= 256) return false;
    this.state.metrics.count(estimated ? 'sidebar.estimatedLocally' : 'sidebar.appliedLocally');
    if (estimated) this.estimateLater(id);
    this.replaceRow({
      ...row, lastSequence: sequence, activityAt: message.createdAt, unreadEstimated: estimated || undefined,
      unreadCount: Math.min(counted, 256),
      lastMessage: {
        id: message.messageId, sequence, senderId: message.senderId, senderUsername: message.senderUsername,
        createdAt: message.createdAt, bodyPreview: message.preview, deleted: false,
      },
    });
    return true;
  }

  activityMessage(frame) {
    const row = this.directory.find(row => row.id === frame.chatId);
    const members = this.sidebarRepairs && this.selected?.id === frame.chatId && this.selected.members?.length
      ? this.selected.members : row?.members;
    const sender = members?.find(member => member.id === frame.senderId);
    return sender ? { ...frame, senderUsername: sender.username, preview: [...frame.body].slice(0, 160).join('') } : null;
  }

  view(id) {
    if (!this.views.has(id)) {
      this.views.set(id, {
        messages: [], baseline: '0', dismissed: '0', loaded: false, reads: '0',
        mutation: '0', visibility: '0', member: '0', pins: '0', memberPins: '0', stateAt: null, readCheck: null, readOwed: null, readRetry: null, readFailures: 0, changesAfter: null, changesSelection: -1, installedWindow: null, ready: null, detached: null,
      });
    }
    return this.views.get(id);
  }

  send(frame) {
    this.socket?.send(frame);
  }

  requireSocket() {
    check(this.connected, 'socketUnavailable');
    return this.socket;
  }

  waitForConnection(signal) {
    if (this.connected || signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const ready = () => {
        this.connectionWaiters.delete(ready);
        signal.removeEventListener('abort', ready);
        resolve();
      };
      this.connectionWaiters.add(ready);
      signal.addEventListener('abort', ready, { once: true });
    });
  }

  get connectionPhase() {
    if (this.connected) return 'connectionReady';
    if (this.openingConnection?.revision === this.connectionRevision) return this.openingConnection.phase;
    return this.pendingConnectionChanges ? 'connectionChange' : 'noConnectionAttempt';
  }

  observeConnection(observe) {
    this.connectionObservers.add(observe);
    observe(this.connectionPhase, performance.now());
    return () => this.connectionObservers.delete(observe);
  }

  reportConnectionPhase() {
    if (!this.connectionObservers.size) return;
    const phase = this.connectionPhase;
    const now = performance.now();
    for (const observe of this.connectionObservers) observe(phase, now);
  }

  offerWatch(frame) {
    if (!this.connected) return false;
    this.watch.set(frame.type, frame);
    this.backgroundTask('watch.flush', async () => {
      try {
        while (this.watch.size && this.connected) {
          const wait = this.watchPace.nextAt - performance.now();
          if (wait > 0) {
            await timers.setTimeout(wait, undefined, { signal: this.state.signal });
            continue;
          }
          const [key, queued] = this.watch.entries().next().value;
          this.watch.delete(key);
          const retry = Object.hasOwn(this.presenceWatchRetries, key) ? this.presenceWatchRetries[key] : null;
          const next = retry ? this.presenceFrame(key) : queued;
          if (!next) {
            if (retry) retry.queued = false;
            continue;
          }
          this.watchPace.nextAt = performance.now() + 1000;
          this.send(next);
          if (!retry?.queued) continue;
          retry.queued = false;
          this.state.metrics.count(watchRetryCounters[key]);
        }
      } finally {
        for (const [type, retry] of Object.entries(this.presenceWatchRetries)) if (retry.queued) this.rearmWatchRetry(type);
      }
    });
    return this.refreshes.has('watch.flush');
  }

  refreshPresence() {
    if (!this.connected || this.presenceRetry) return;
    for (const type of Object.keys(this.presenceWatchRetries)) {
      if (this.presenceFrame(type)) this.offerWatch({ type });
      else this.watch.delete(type);
    }
  }

  presenceFrame(type) {
    if (!this.connected || this.presenceRetry || this.presenceWatchRetries[type].timer) return null;
    if (type === FrameType.WATCH_ONLINE_COUNT) {
      const chat = this.selected;
      const countChat = chat?.kind === 'GROUP' && chat.memberCount >= 1 && chat.memberCount <= LIVE_ONLINE_COUNT_MAX_MEMBERS
        ? chat.id : null;
      return countChat === this.socket.onlineCountChat ? null : { type, ...(countChat ? { chatId: countChat } : {}) };
    }
    const directPeers = this.directory.filter(chat => chat.kind === 'DIRECT').flatMap(chat => chat.members);
    const memberIds = [...(this.selected?.members ?? []), ...directPeers]
      .map(member => member.id).filter(id => id !== this.credentials.userId);
    const targets = new Set([...new Set(memberIds)].slice(0, MAX_PRESENCE_TARGETS));
    const watched = this.socket.presenceTargets;
    const add = [...targets].filter(id => !watched?.has(id));
    const remove = [...(watched?.keys() ?? [])].filter(id => !targets.has(id));
    if (!watched) return { type, reset: true, add };
    return add.length || remove.length ? { type, add, remove } : null;
  }

  watchFailed(frame) {
    if (frame.requestId || !retriedWatchErrors.has(frame.code)) return;
    if (frame.command === undefined) this.resyncPresence();
    else if (Object.hasOwn(this.presenceWatchRetries, frame.command)) this.retryWatch(frame.command);
  }

  retryWatch(type) {
    if (!this.connected) return;
    const retry = this.presenceWatchRetries[type];
    const now = performance.now();
    if (now - retry.failedAt >= PRESENCE_RETRY_QUIET_MS) retry.delay = PRESENCE_RETRY_MS;
    retry.failedAt = now;
    if (retry.timer || retry.queued || this.presenceRetry) return;
    const wait = retry.delay + this.actor % 1000;
    retry.delay = Math.min(retry.delay * 2, PRESENCE_RETRY_MAX_MS);
    if (type === FrameType.WATCH_PRESENCE) this.socket.resetPresenceWatch();
    else this.socket.resetOnlineCountWatch();
    this.watch.delete(type);
    this.armWatchRetry(type, this.socket, wait);
  }

  armWatchRetry(type, socket, wait) {
    const retry = this.presenceWatchRetries[type];
    Object.assign(retry, { socket, wait });
    retry.timer = setTimeout(() => {
      retry.timer = null;
      if (this.socket !== socket || !this.connected || this.state.acceptingEvents === false) return;
      if (!this.presenceFrame(type)) return;
      retry.queued = true;
      if (!this.offerWatch({ type })) this.rearmWatchRetry(type);
    }, wait);
    retry.timer.unref();
  }

  rearmWatchRetry(type) {
    const retry = this.presenceWatchRetries[type];
    retry.queued = false;
    this.watch.delete(type);
    if (retry.timer || this.presenceRetry || this.socket !== retry.socket || !this.connected) return;
    this.armWatchRetry(type, retry.socket, retry.wait);
  }

  cancelWatchRetries() {
    for (const retry of Object.values(this.presenceWatchRetries)) {
      clearTimeout(retry.timer);
      retry.timer = null;
      retry.queued = false;
    }
  }

  resyncPresence() {
    if (!this.connected) return;
    const now = performance.now();
    if (now - this.lastPresenceErrorAt >= PRESENCE_RETRY_QUIET_MS) this.presenceRetryDelay = PRESENCE_RETRY_MS;
    this.lastPresenceErrorAt = now;
    if (this.presenceRetry) return;
    this.cancelWatchRetries();
    const socket = this.socket;
    const wait = this.presenceRetryDelay + this.actor % 1000;
    this.presenceRetryDelay = Math.min(this.presenceRetryDelay * 2, PRESENCE_RETRY_MAX_MS);
    socket.resetPresence();
    this.watch.delete(FrameType.WATCH_PRESENCE);
    this.watch.delete(FrameType.WATCH_ONLINE_COUNT);
    this.presenceRetry = setTimeout(() => {
      this.presenceRetry = null;
      if (this.socket !== socket || !this.connected || this.state.acceptingEvents === false) return;
      this.state.metrics.count('presence.resyncs');
      this.refreshPresence();
    }, wait);
    this.presenceRetry.unref();
  }

  setForeground(foreground) {
    if (this.foreground === foreground) return;
    this.foreground = foreground;
    if (this.connected) this.send({ type: 'activity', active: foreground, visible: foreground });
  }

  sidebar() {
    if (!this.connected) return;
    const channels = this.directory.slice(0, 14).filter(chat => chat.kind === 'GROUP').map(chat => `group:${chat.id}:latest`).sort();
    const key = channels.join(',');
    if (key === this.watchedChannels) return;
    if (this.watchRetry?.key === key && this.watchRetry.connection === this.connection) return;
    this.cancelWatchRetry();
    if (key !== this.attemptedChannels) this.watchRetries = 0;
    this.watchedChannels = key;
    this.attemptedChannels = key;
    this.watchRequest = ulid();
    this.offerWatch({ type: 'watch', requestId: this.watchRequest, mode: 'latest', window: 1000, channels });
  }

  watchRejected(code) {
    this.watchRequest = null;
    if (!['RATE_LIMITED', 'ROOM_LIMIT', 'DEPENDENCY_UNAVAILABLE'].includes(code)) return;
    const key = this.watchedChannels;
    this.watchedChannels = null;
    this.cancelWatchRetry();
    const retry = { key, connection: this.connection, timer: null };
    retry.timer = setTimeout(() => {
      if (this.watchRetry !== retry || retry.connection !== this.connection) return;
      this.watchRetry = null;
      if (this.phase === 'open') this.sidebar();
    }, Math.min(1000 * 2 ** this.watchRetries++, 30_000));
    this.watchRetry = retry;
  }

  cancelWatchRetry() {
    if (this.watchRetry) clearTimeout(this.watchRetry.timer);
    this.watchRetry = null;
  }

  resetWatchState() {
    this.cancelWatchRetry();
    clearTimeout(this.presenceRetry);
    this.presenceRetry = null;
    this.presenceRetryDelay = PRESENCE_RETRY_MS;
    this.lastPresenceErrorAt = -Infinity;
    this.cancelWatchRetries();
    this.presenceWatchRetries = idleWatchRetries();
    this.watchedChannels = null;
    this.attemptedChannels = null;
    this.watchRequest = null;
    this.watchRetries = 0;
  }

  fencePreviews(id, through) {
    const current = this.fences.get(id);
    if (current !== undefined && !greater(through, current)) return;
    this.fences.set(id, through);
    const row = this.sidebarRepairs?.row(id);
    if (row?.lastMessage && !greater(row.lastMessage.sequence, through)) this.replaceRow({ ...row, lastMessage: null });
  }

  leaveStream(chat) {
    if (chat.kind !== 'GROUP' || !this.confirmedStreams.has(chat.id)) {
      this.unsubscribeStream(chat.id);
      return;
    }
    this.lingering.delete(chat.id);
    while (this.lingering.size >= LINGER_MAX) this.expireLingering(this.lingering.keys().next().value);
    this.lingering.set(chat.id, { timer: setTimeout(() => this.expireLingering(chat.id), LINGER_MS), arrivals: [] });
  }

  resumeStream(id) {
    const entry = this.lingering.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.lingering.delete(id);
    return true;
  }

  observeLingering(id) {
    const entry = this.lingering.get(id);
    if (!entry) return;
    const now = performance.now();
    entry.arrivals.push(now);
    while (entry.arrivals.length && entry.arrivals[0] <= now - LINGER_RATE_WINDOW_MS) entry.arrivals.shift();
    if (entry.arrivals.length > LINGER_MAX_RATE * LINGER_RATE_WINDOW_MS / 1000) this.expireLingering(id);
  }

  expireLingering(id) {
    if (this.resumeStream(id)) this.unsubscribeStream(id);
  }

  unsubscribeStream(id) {
    this.confirmedStreams.delete(id);
    if (this.connected) this.send({ type: 'unsubscribe', chatId: id });
  }

  forgetStreams() {
    for (const entry of this.lingering.values()) clearTimeout(entry.timer);
    this.lingering.clear();
    this.confirmedStreams.clear();
  }

  session(work) {
    const next = this.sessionWork.then(work);
    this.sessionWork = next.catch(() => {});
    return next;
  }

  connectionChange(work) {
    this.pendingConnectionChanges++;
    this.reportConnectionPhase();
    const next = this.connectionWork.then(work);
    const settled = () => {
      this.pendingConnectionChanges--;
      this.reportConnectionPhase();
    };
    this.connectionWork = next.then(settled, settled);
    return next;
  }

  connect(revision = this.connectionRevision, capacitySignal = this.connectionRecovery.signal, settle) {
    return this.connectionChange(async () => {
      capacitySignal.throwIfAborted();
      check(revision === this.connectionRevision, 'socketClosed');
      if (this.socket) {
        this.connection++;
        this.endSelection();
        this.resetForward();
        this.subscribedTo = null;
        this.watch.clear();
        this.resetWatchState();
        this.forgetStreams();
        const closing = this.socket.close();
        this.reportConnectionPhase();
        await closing;
        this.socket = null;
        capacitySignal.throwIfAborted();
      }
      const socket = new Socket(this.state.http, this.credentials, frame => {
        if (this.socket === socket && revision === this.connectionRevision) this.onFrame(frame);
      }, () => this.lost(socket, revision));
      this.socket = socket;
      this.subscriptionOwnerUnknown = false;
      const opening = this.openingConnection = { revision, phase: 'connectionChange' };
      const advance = phase => {
        opening.phase = phase;
        this.reportConnectionPhase();
      };
      try {
        await socket.open(capacitySignal, advance);
        capacitySignal.throwIfAborted();
        const settling = settle?.() ?? 0;
        if (settling > 0) await timers.setTimeout(settling, undefined, { signal: capacitySignal });
        check(revision === this.connectionRevision, 'socketClosed');
        if (!this.foreground) this.send({ type: 'activity', active: false, visible: false });
        this.subscribe(this.selected);
        this.reportConnectionPhase();
        for (const ready of this.connectionWaiters) ready();
      } catch (error) {
        const closing = socket.close();
        advance('connectionChange');
        await closing;
        if (this.socket === socket) this.socket = null;
        throw error;
      } finally {
        this.openingConnection = null;
      }
    });
  }

  lost(socket, revision) {
    if (this.socket !== socket || revision !== this.connectionRevision || this.state.acceptingEvents === false) return;
    const recovery = AbortSignal.any([this.connectionRecovery.signal, this.state.signal]);
    const current = () => !recovery.aborted && revision === this.connectionRevision;
    this.backgroundTask('socket.reconnect', async () => {
      const started = performance.now();
      for (let attempt = 1; ; attempt++) {
        try {
          await timers.setTimeout(reconnectDelay(attempt, this.random), undefined, { signal: recovery });
        } catch (error) {
          if (recovery.aborted) return;
          throw error;
        }
        if (!current() || this.connected) return;
        this.state.metrics.count('socket.reconnectAttempts');
        try {
          await this.connect(revision, this.connectionRecovery.signal, () =>
            [...this.pendingSends].some(record => !record.saved && !record.rejected) ? 0 : settleDelay(this.random));
          break;
        } catch (error) {
          if (!current()) return;
          if (error instanceof Fault && /^http40[13]$/.test(error.code)) throw error;
        }
      }
      this.state.metrics.count('socket.reconnects');
      this.state.metrics.observe('socket.reconnect', performance.now() - started);
      await this.restoreAfterReconnect();
    });
  }

  restoreAfterReconnect() {
    const chat = this.selected;
    this.refreshPresence();
    this.backgroundTask('sidebar.initial', async () => {
      await timers.setTimeout(250, undefined, { signal: this.state.signal });
      this.sidebar();
    });
    return join([chat && this.catchUp(chat.id), this.refreshFeatures(chat, true), this.reconcile()]);
  }

  cancelConnectionRecovery() {
    this.connectionRecovery.abort(new Fault('socketClosed'));
    this.connectionRecovery = new AbortController();
  }

  disconnect() {
    this.connectionRevision++;
    this.cancelConnectionRecovery();
    this.connection++;
    this.socket?.retire?.();
    this.endSelection();
    this.resetForward();
    this.subscribedTo = null;
    this.watch.clear();
    this.resetWatchState();
    this.forgetStreams();
    return this.connectionChange(async () => {
      const socket = this.socket;
      await socket?.close();
      if (this.socket === socket) this.socket = null;
    });
  }

  async startup(restore, started, revision = this.connectionRevision) {
    check(revision === this.connectionRevision, 'socketClosed');
    const capacitySignal = this.connectionRecovery.signal;
    this.phase = 'opening';
    if (this.liveRefreshLifetime.signal.aborted) this.liveRefreshLifetime = new AbortController();
    this.foreground = true;
    if (restore) {
      const result = await this.state.http.request(this.credentials, '/auth/session', 'GET', undefined, { capacitySignal });
      capacitySignal.throwIfAborted();
      check(result?.userId === this.credentials.userId && result.deviceId === this.credentials.deviceId, 'wrongSession');
    }
    await join([
      this.refreshDirectory().then(() => this.state.metrics.observe('appOpen.sidebarReady', performance.now() - started)),
      this.connect(revision, capacitySignal),
    ]);
    capacitySignal.throwIfAborted();
    check(revision === this.connectionRevision, 'socketClosed');
    this.phase = 'open';
    this.refreshPresence();
    this.backgroundTask('sidebar.initial', async () => {
      await timers.setTimeout(250, undefined, { signal: this.state.signal });
      this.sidebar();
    });
  }

  async close() {
    this.phase = 'closed';
    this.liveRefreshLifetime.abort();
    this.navigation++;
    this.sendLifetime.abort();
    this.sendLifetime = new AbortController();
    for (const timer of this.estimates.values()) clearTimeout(timer);
    this.estimates.clear();
    this.cancelWatchRetry();
    this.forgetStreams();
    this.forwardSelection = null;
    this.selected = null;
    this.watch.clear();
    this.summaries.clear();
    this.sidebarRepairs?.reset();
    await this.disconnect();
  }

  subscribe(chat) {
    if (!chat || !this.connected) return;
    const view = this.view(chat.id);
    if (view.dismissed !== '0') this.send({ type: 'dismissed', chatId: chat.id, sequence: view.dismissed });
    const room = chat.kind === 'GROUP' ? 'group:' + chat.id : 'user:' + this.credentials.userId;
    this.send({ type: 'subscribe_many', subscriptions: [{
      chatId: chat.id, kind: chat.kind, lastAppliedSequence: view.baseline, ...this.roomCursors.get(room),
    }] });
    if (chat.kind === 'GROUP' && this.selected?.id === chat.id) {
      this.groupSubscription ??= { chatId: chat.id, attempts: 0, timer: null, failure: null, waiting: false };
      if (this.groupSubscription.waiting) this.subscriptionOwnerUnknown = true;
      this.groupSubscription.waiting = true;
    } else {
      this.subscriptionOwnerUnknown = true;
    }
  }

  clearGroupSubscription() {
    clearTimeout(this.groupSubscription?.timer);
    this.groupSubscription = null;
  }

  retryGroupSubscription(frame) {
    const subscription = this.groupSubscription;
    if (frame.requestId || !subscription || this.subscriptionOwnerUnknown || !this.connected ||
        this.selected?.id !== subscription.chatId || ![FrameType.SUBSCRIBE, FrameType.SUBSCRIBE_MANY].includes(frame.command)) return false;
    if (!subscription.waiting || !retriedWatchErrors.has(frame.code) || subscription.attempts >= GROUP_SUBSCRIBE_RETRIES) {
      this.clearGroupSubscription();
      return false;
    }
    subscription.waiting = false;
    subscription.failure = frame.code;
    subscription.timer = setTimeout(() => {
      subscription.timer = null;
      if (this.groupSubscription !== subscription || !this.connected || this.state.acceptingEvents === false) return;
      this.state.metrics.count('subscription.retries');
      try {
        this.subscribe(this.selected);
      } catch (error) {
        this.clearGroupSubscription();
        this.state.metrics.failure('subscription.retryWrite', error);
      }
    }, reconnectDelay(++subscription.attempts, this.random));
    subscription.timer.unref();
    return true;
  }

  finishGroupSubscription() {
    if (this.groupSubscription?.failure && this.connected) {
      this.state.metrics.failure('subscription.cutoff', new Fault(this.groupSubscription.failure));
    }
    this.clearGroupSubscription();
  }

  install(id, page, replace = false) {
    const view = this.view(id);
    const messages = orderedMessages(page, id);
    view.messages = replace ? messages : mergeMessages(view.messages, messages);
    return view;
  }

  async latest(id, protection = null) {
    const selection = this.selection;
    const page = await this.get(chatPath(id) + '/messages', { limit: pageSize });
    check(isSeq(page?.coverageThroughSequence) && isSeq(page?.mutationSeq) && isSeq(page?.visibilitySeq));
    const messages = orderedMessages(page, id);
    const view = this.view(id);
    if (protection && (protection.owner !== windowOwner(view) || protection.installed !== view.installedWindow)) return null;
    if (windowOwner(view) > selection || view.changesAfter !== null && (greater(view.mutation, page.coverageThroughSequence) || greater(view.visibility, page.visibilitySeq))) return null;
    const ahead = view.messages.filter(message => greater(message.sequence, page.coverageThroughSequence));
    view.messages = mergeMessages(messages, ahead);
    const installation = { selection };
    view.installedWindow = installation;
    if (greater(page.coverageThroughSequence, view.baseline)) {
      view.baseline = page.coverageThroughSequence;
      view.dismissed = view.baseline;
      if (this.connected) this.send({ type: 'dismissed', chatId: id, sequence: view.dismissed });
    }
    view.loaded = true;
    view.mutation = page.mutationSeq;
    view.visibility = page.visibilitySeq;
    for (const message of page.messages) this.state.recovered(this, message);
    if (this.selected?.id === id && this.selection === selection && view.changesAfter === null) {
      view.changesAfter = page.mutationSeq;
      view.changesSelection = selection;
      this.refreshChanges(id);
    }
    return installation;
  }

  catchUp(id, required = '0') {
    const view = this.view(id);
    if (greater(required, view.catchUpRequired ?? '0')) view.catchUpRequired = required;
    if (view.catchingUp) return view.catchingUp;
    const recovery = recoveryState(this.selection, view);
    const work = (async () => {
      try {
        do {
          await view.ready?.catch(() => {});
          const wanted = view.catchUpRequired ?? '0';
          await this.loadCatchUp(id, wanted, recovery);
          check(!greater(wanted, view.baseline), 'catchUpGap');
          check(this.selected?.id !== id || view.changesAfter !== null || view.ready !== null || !recovery.window, 'catchUpCursorMissing');
        } while (greater(view.catchUpRequired ?? '0', view.baseline) || this.selected?.id === id && view.changesAfter === null);
      } finally {
        if (view.catchingUp === work) view.catchingUp = null;
      }
    })();
    view.catchingUp = work;
    return view.catchingUp;
  }

  async protectWindow(id, recovery) {
    const view = this.view(id);
    if (windowOwner(view) <= recovery.selection && view.installedWindow === recovery.installation) return { owner: windowOwner(view), installed: view.installedWindow };
    const ready = view.ready;
    await ready?.catch(() => {});
    if (view.ready && view.ready !== ready) return false;
    if (view.installedWindow && view.installedWindow !== recovery.installation && recovery.window?.installation !== view.installedWindow) {
      recovery.window = { installation: view.installedWindow, ids: new Set(view.messages.map(message => message.id)) };
    }
    return { owner: windowOwner(view), installed: view.installedWindow };
  }

  async refreshSnapshot(id, required = '0', recovery = recoveryState(this.selection, this.view(id))) {
    const view = this.view(id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const protection = await this.protectWindow(id, recovery);
      if (!protection || protection.owner !== windowOwner(view) || protection.installed !== view.installedWindow) continue;
      if (recovery.window) {
        if (!recovery.hasMore && !greater(required, view.baseline)) return;
        check(recovery.remainingPages > 0, 'catchUpGap');
        return this.catchUpPages(id, required, recovery);
      }
      const installation = await this.latest(id, protection);
      if (installation) {
        recovery.installation = installation;
        recovery.hasMore = false;
        return;
      }
      if (!recovery.hasMore && !greater(required, view.baseline)) return;
      check(recovery.remainingPages > 0 || protection.installed === view.installedWindow, 'catchUpGap');
    }
    throw new Fault('catchUpSnapshotStale');
  }

  async loadCatchUp(id, required, recovery = recoveryState(this.selection, this.view(id))) {
    const view = this.view(id);
    if (windowOwner(view) > recovery.selection || !view.loaded || view.detached || this.selected?.id === id && view.changesAfter === null) {
      await this.refreshSnapshot(id, required, recovery);
      return;
    }
    return this.catchUpPages(id, required, recovery);
  }

  async catchUpPages(id, required, recovery = recoveryState(this.selection, this.view(id))) {
    const view = this.view(id);
    const baseline = view.baseline;
    let afterSeq = baseline;
    while (recovery.remainingPages > 0) {
      let accepted = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        let protection = await this.protectWindow(id, recovery);
        if (!protection || protection.owner !== windowOwner(view) || protection.installed !== view.installedWindow) continue;
        const page = await this.get(chatPath(id) + '/messages', { afterSeq, limit: pageSize });
        check(isSeq(page?.coverageThroughSequence) && isSeq(page?.nextSequence) && typeof page.hasMore === 'boolean');
        const messages = orderedMessages(page, id);
        protection = await this.protectWindow(id, recovery);
        if (!protection || protection.owner !== windowOwner(view) || protection.installed !== view.installedWindow) continue;
        if (recovery.window) {
          check(isSeq(page.snapshotSequence) && isSeq(page.visibilitySeq), 'invalidHistorySnapshot');
          if (greater(view.mutation, page.snapshotSequence) || greater(view.visibility, page.visibilitySeq)) continue;
        }
        const visible = recovery.window ? messages.filter(message => recovery.window.ids.has(message.id)) : messages;
        view.messages = mergeMessages(view.messages, visible);
        for (const message of messages) this.state.recovered(this, message);
        recovery.remainingPages--;
        recovery.hasMore = page.hasMore;
        if (greater(page.coverageThroughSequence, view.baseline)) view.baseline = page.coverageThroughSequence;
        if (!page.hasMore) {
          check(!greater(required, view.baseline), 'catchUpGap');
          if (this.connected && greater(view.baseline, baseline) && greater(view.baseline, view.dismissed)) {
            this.send({ type: 'applied', chatId: id, sequence: view.baseline });
          }
          return;
        }
        check(greater(page.nextSequence, afterSeq), 'catchUpCursor');
        afterSeq = page.nextSequence;
        accepted = true;
        break;
      }
      check(accepted, 'catchUpSnapshotStale');
    }
    await this.refreshSnapshot(id, required, recovery);
  }

  async sync(id, { primary = false, seen } = {}) {
    const view = this.view(id);
    const selection = this.selection;
    const selected = this.selected?.id;
    const originalSelection = () => this.selection === selection && this.selected?.id === selected;
    const trace = (kind, fields) => {
      if (originalSelection()) this.traceRead(id, kind, fields);
    };
    view.stateAt = performance.now();
    const minSeq = seen && greater(seen, view.baseline) ? seen : view.baseline;
    const fresh = !primary && view.loaded ? { minSeq, minMemberSeq: view.member } : {};
    trace('stateRequested', { primary: primary || !view.loaded });
    let current;
    try {
      current = await this.get(chatPath(id) + '/state', fresh);
      check(isSeq(current?.lastSeq) && isSeq(current.mutationSeq) && isSeq(current.memberSeq) && isSeq(current.visibilitySeq) &&
        isSeq(current.pinsSeq) && isSeq(current.memberPinsSeq) &&
        isSeq(current.ownReadThrough) && isSeq(current.otherReadThrough), 'invalidState');
    } catch (error) {
      trace('stateFailed', { code: error instanceof Fault ? error.code : 'unexpected' });
      throw error;
    }
    if (originalSelection()) {
      trace('stateReceived', { ownReadThrough: current.ownReadThrough, otherReadThrough: current.otherReadThrough,
        lastSeq: current.lastSeq, historyOpening: view.ready !== null, changeCursor: view.changesAfter });
      if (greater(current.ownReadThrough, view.reads)) view.reads = current.ownReadThrough;
      this.state.readNotification(this, id, { throughSequence: current.ownReadThrough, maxOtherReadSequence: current.otherReadThrough });
    }
    await view.ready?.catch(() => {});
    if (this.selected?.id === id && view.changesAfter === null) await this.catchUp(id, current.lastSeq);
    if (greater(current.memberSeq, view.member)) view.member = current.memberSeq;
    if (greater(current.pinsSeq, view.pins) || greater(current.memberPinsSeq, view.memberPins)) {
      view.pins = current.pinsSeq;
      view.memberPins = current.memberPinsSeq;
      await this.get(chatPath(id) + '/pins', { limit: 50 });
    }
    if (greater(current.mutationSeq, view.mutation) && view.changesAfter !== null) await this.refreshChanges(id);
    if (greater(current.visibilitySeq, view.visibility)) {
      const ids = view.messages.map(message => message.id);
      for (let i = 0; i < ids.length; i += 100) {
        const messageIds = ids.slice(i, i + 100);
        const result = await this.change(chatPath(id) + '/messages/resolve', 'POST', { messageIds });
        const fresh = orderedMessages(result, id, false).sort((a, b) => greater(a.sequence, b.sequence) ? 1 : -1);
        view.messages = view.messages.filter(message => !messageIds.includes(message.id));
        this.install(id, { messages: fresh });
      }
      view.visibility = current.visibilitySeq;
      await this.refreshSnapshot(id, current.lastSeq);
    } else if (!view.loaded || greater(current.lastSeq, view.baseline)) {
      await this.catchUp(id, current.lastSeq);
    }
  }

  refreshChanges(id) {
    const selection = this.selection;
    const view = this.view(id);
    if (view.changesAfter === null || this.selected?.id !== id) return;
    return this.backgroundTask('live.changes/' + id + '/' + selection, async () => {
      let afterSeq = view.changesAfter;
      for (let n = 0; n < 10 && afterSeq !== null && this.selected?.id === id && this.selection === selection; n++) {
        const page = await this.get(chatPath(id) + '/messages/changes', { afterSeq, limit: 100 });
        this.state.metrics.count('changes.pages');
        if (this.selected?.id !== id || this.selection !== selection || view.changesAfter === null) return;
        check(isSeq(page?.lastSeq) && isSeq(page.nextSeq) && typeof page.resetRequired === 'boolean' &&
          Array.isArray(page.changes) && page.changes.length <= 100, 'invalidChanges');
        if (page.resetRequired) break;
        check(!greater(afterSeq, page.nextSeq) && !greater(page.nextSeq, page.lastSeq) &&
          (page.nextSeq !== afterSeq || page.nextSeq === page.lastSeq), 'changesCursor');
        let previous = afterSeq;
        for (const change of page.changes) {
          check(isSeq(change.seq) && !greater(previous, change.seq) &&
            !greater(change.seq, page.nextSeq), 'invalidChangeSeq');
          previous = change.seq;
          if (change.kind === 'UPSERT') {
            const [message] = orderedMessages({ messages: [change.message] }, id);
            check(message.id === change.messageId && message.sequence === change.sequence, 'invalidUpsert');
            view.messages = view.messages.map(old =>
              old.id === message.id && greater(message.messageVersion, old.messageVersion) ? message : old);
          } else if (change.kind === 'REMOVED') {
            check(isId(change.messageId) && isSeq(change.sequence), 'invalidRemoval');
            view.messages = view.messages.filter(message => message.id !== change.messageId);
          } else {
            check(change.kind === 'CLEARED' && isSeq(change.clearedThroughSequence), 'invalidClear');
            view.messages = view.messages.filter(message => greater(message.sequence, change.clearedThroughSequence));
          }
        }
        afterSeq = page.nextSeq;
        view.changesAfter = afterSeq;
        view.changesSelection = selection;
        if (greater(afterSeq, view.mutation)) view.mutation = afterSeq;
        if (afterSeq === page.lastSeq) return;
      }
      if (this.selected?.id !== id || this.selection !== selection) return;
      const installed = await this.latest(id);
      if (installed && this.selected?.id === id && this.selection === selection) {
        view.changesAfter = view.mutation;
        view.changesSelection = selection;
      }
    });
  }

  async refreshFeatures(chat, force = false) {
    if (!chat || !this.connected) return;
    const selected = this.selectionOwner(chat);
    const row = this.directory.find(item => item.id === chat.id);
    if (this.dirtyRosters.has(chat) || chat.members.length === 0 || (row && row.memberCount !== chat.memberCount)) {
      await this.refreshRoster(chat, selected);
    }
    if (!selected()) return;
    if (this.selected === chat) this.refreshPresence();
    if (force || this.view(chat.id).stateAt === null || performance.now() - this.view(chat.id).stateAt >= STATE_CHECK_MS) await this.sync(chat.id);
  }

  selectionOwner(chat) {
    const selection = this.selection;
    return () => !this.sidebarRepairs || this.selected === chat && this.selection === selection;
  }

  markRosterDirty(chat) {
    this.rosterRevision++;
    this.dirtyRosters.add(chat);
  }

  async refreshRoster(chat, selected) {
    if (!selected()) return;
    const request = ++this.rosterRevision;
    const current = () => selected() && (!this.sidebarRepairs || request === this.rosterRevision);
    try {
      const details = await this.get(chatPath(chat.id));
      if (!current()) return 'superseded';
      check(details?.id === chat.id && Array.isArray(details.members), 'invalidChatMembers');
      chat.members = details.members;
      chat.memberCount = details.memberCount;
      this.dirtyRosters.delete(chat);
      return 'installed';
    } catch (error) {
      if (!current()) return 'superseded';
      if (this.sidebarRepairs && error instanceof Fault && error.code === 'http404') this.revokeSidebarRow(chat.id, true);
      else throw error;
    }
  }

  async openChat(chat, started) {
    const navigation = ++this.navigation;
    if (typeof chat === 'function') chat = await chat();
    if (navigation !== this.navigation) return;
    this.forwardSelection = null;
    return this.selectChat(chat, started);
  }

  beginForward(destination, navigation, connection) {
    if (!this.connected || this.navigation !== navigation || this.connection !== connection || this.plannedChat?.id !== destination.id) return null;
    return this.forwardSelection = { destination };
  }

  openForwardSource(owner, chat) {
    if (owner && this.forwardSelection === owner) return this.selectChat(chat, performance.now());
  }

  restoreForward(owner) {
    if (!owner || this.forwardSelection !== owner) return;
    this.forwardSelection = null;
    if (owner.destination && this.selected?.id !== owner.destination.id) {
      return this.selectChat(owner.destination, performance.now());
    }
  }

  resetForward() {
    this.selected = this.plannedChat;
    this.forwardSelection = null;
  }

  async selectChat(chat, started) {
    if (this.selected?.id === chat.id && (this.view(chat.id).ready || this.view(chat.id).changesAfter !== null)) {
      await this.view(chat.id).ready;
      this.state.metrics.observe('chatOpen.firstPageReady', performance.now() - started);
      return;
    }
    this.endSelection();
    this.subscribedTo = null;
    const resumed = this.selected?.id !== chat.id && this.resumeStream(chat.id);
    if (this.selected && this.selected.id !== chat.id && this.connected) this.leaveStream(this.selected);
    this.selected = chat;
    if (!resumed) this.subscribe(chat);
    const view = this.view(chat.id);
    view.changesAfter = null;
    const selection = this.selection;
    view.changesSelection = selection;
    const ready = (async () => {
      try {
        if (view.detached) {
          const anchor = view.detached;
          await this.around(chat.id, anchor, true);
        } else await this.latest(chat.id);
        this.state.metrics.observe('chatOpen.firstPageReady', performance.now() - started);
        if (this.selected?.id === chat.id && this.selection === selection && view.changesAfter === null) {
          view.changesAfter = view.mutation;
          view.changesSelection = selection;
          this.refreshChanges(chat.id);
        }
      } finally {
        if (view.ready === ready) view.ready = null;
      }
    })();
    view.ready = ready;
    const features = this.refreshFeatures(chat, true);
    const unread = chat.markedUnread || this.directory.find(row => row.id === chat.id)?.markedUnread;
    await join([ready, features, ...(unread ? [
      this.change(chatPath(chat.id) + '/unread-mark', 'DELETE'),
    ] : [])]);
  }

  async around(id, anchor, restoring = false) {
    const selection = this.selection;
    const result = await this.get(chatPath(id) + '/messages/around', {
      messageId: anchor.id, ...(restoring ? { anchorSequence: anchor.sequence } : {}), limit: pageSize,
    });
    check(isSeq(result?.mutationSeq), 'invalidAround');
    const view = this.view(id);
    if (windowOwner(view) > selection) return;
    this.install(id, result, true);
    view.installedWindow = { selection };
    if (greater(result.mutationSeq, view.mutation)) view.mutation = result.mutationSeq;
    view.detached = view.messages.find(message => message.id === result.anchorMessageId) ?? anchor;
  }

  async reconcile(target) {
    while (target?.statusCheck) {
      const { work, attempt } = target.statusCheck;
      const result = (await work).get(target.requestId);
      if (result !== 'UNKNOWN' || attempt === target.attempt) return result;
    }
    const incomplete = [...this.pendingSends].filter(record => !record.saved && !record.rejected);
    if (!incomplete.length || target && !incomplete.includes(target)) return;
    const batch = [target, ...incomplete.filter(record => record !== target)]
      .filter(record => record && !record.statusCheck).slice(0, 100);
    if (batch.length) {
      const work = this.sendStatuses(batch).finally(() => {
        for (const record of batch) record.statusCheck = null;
      });
      for (const record of batch) record.statusCheck = { work, attempt: record.attempt };
    }
    if (target) return (await target.statusCheck.work).get(target.requestId);
    await join([...new Set(incomplete.map(record => record.statusCheck?.work).filter(Boolean))]);
  }

  async sendStatuses(batch) {
    const requestIds = batch.map(record => record.requestId);
    this.state.metrics.count('send.statusRequests');
    const response = await checkSendStatuses(batch, 'traffic', () =>
      this.change('/sends/status', 'POST', { requestIds }));
    check(Array.isArray(response?.results) && response.results.length === batch.length, 'invalidSendStatuses');
    const results = new Map(response.results.map(row => [row?.requestId, row?.result]));
    for (const requestId of requestIds) {
      check(['SAVED', 'REJECTED', 'UNKNOWN'].includes(results.get(requestId)?.status), 'invalidSendStatuses');
    }
    for (const record of batch) {
      const result = results.get(record.requestId);
      if (result.status === 'SAVED') this.state.saved(record, result, false);
      if (result.status === 'REJECTED') record.finish(null, 'rejectedByStatus');
      results.set(record.requestId, result.status);
    }
    return results;
  }

  onFrame(frame) {
    if (this.state.acceptingEvents === false) return;
    const { metrics } = this.state;
    const { type, chatId } = frame;
    metrics.count('frame.' + type);
    if (type === 'error') {
      if (frame.code === 'RATE_LIMITED' || frame.code === 'INVALID_FRAME') {
        const command = clientCommands.has(frame.command) ? frame.command
          : this.state.sends?.has(frame.requestId) ? FrameType.SEND : 'unknown';
        metrics.count((frame.code === 'RATE_LIMITED' ? 'socket.rateLimited.' : 'socket.invalidFrame.') + command);
      }
      if (!this.retryGroupSubscription(frame)) {
        metrics.failure('socket.server', new Fault(statusCodes.has(frame.code) ? frame.code : 'socketError'));
      }
      this.watchFailed(frame);
    }
    if (type === 'queued') {
      const record = this.state.sends?.get(frame.requestId);
      if (record?.device === this && !record.queued) {
        record.queued = true;
        record.wake?.abort();
      }
      if (record?.device === this && record.timing) sendTiming(record, 'queued');
    }
    if (type === 'latest') {
      for (const item of frame.items) {
        const latestChat = latestChatId(item.channel);
        if (latestChat && item.stale === true && this.sidebarRepairs) {
          metrics.count('sidebar.stale');
          this.sidebarRepairs.invalidate(latestChat);
          this.summaryLater(latestChat, true);
          continue;
        }
        const data = item.data;
        if (!latestChat || data?.chatId !== latestChat || !isSeq(data.sequence)) continue;
        if (this.sidebarRepairs && (data.sequence === '0' || !validLatestData(data))) continue;
        if (!data.messageId || !this.applyActivity(latestChat, data.sequence, data, item.skipped)) this.summaryLater(latestChat, true, data.sequence);
      }
      return;
    }
    if (type === 'unsubscribed') {
      const id = latestChatId(frame.channel);
      if (id && this.sidebarRepairs) this.revokeSidebarRow(id, frame.reason === 'closed');
      else this.refreshDirectoryLater();
      return;
    }
    if (type === 'subscribed') this.confirmedStreams.add(chatId);
    if (type === 'subscription_expired') {
      this.resumeStream(chatId);
      this.confirmedStreams.delete(chatId);
    }
    if (type === 'error' && frame.requestId && frame.requestId === this.watchRequest) {
      this.watchRejected(frame.code);
      return;
    }
    if (this.sidebarRepairs && (type === 'chat_deleted' || type === 'member_removed' && frame.memberId === this.credentials.userId)) {
      this.revokeSidebarRow(chatId, true);
      return;
    }
    if (this.sidebarRepairs && ['membership_changed', 'member_removed'].includes(type) && this.selected?.id === chatId) {
      this.markRosterDirty(this.selected);
    }
    if (type === 'history_changed' && frame.memberSeq !== undefined) this.fencePreviews(chatId, frame.sequence);
    if (type === 'message_saved') {
      this.observeLingering(chatId);
      const message = this.activityMessage(frame);
      if (this.sidebarRepairs && !this.sidebarRepairs.row(chatId)) this.refreshDirectoryLater();
      else if (!message || !this.applyActivity(chatId, frame.sequence, message)) this.summaryLater(chatId, false, frame.sequence);
    } else if (type === 'message_changed' || type === 'history_changed' ||
        (type === 'reads_changed' && frame.memberSeq !== undefined)) {
      this.sidebarRepairs?.invalidate(chatId);
      this.summaryLater(chatId, false);
    } else if (type === 'chat_preferences_changed') {
      this.sidebarRepairs?.invalidate(chatId);
      if (this.directory.some(row => row.id === chatId)) this.summaryLater(chatId, false);
      else this.refreshDirectoryLater();
    }
    if (['history_changed', 'chat_created', 'membership_changed', 'member_removed'].includes(type)) {
      this.refreshDirectoryLater();
    }
    if (type === 'message_saved') {
      this.state.notification(this, frame);
      const view = this.view(chatId);
      if (greater(frame.sequence, view.dismissed) && BigInt(frame.sequence) === BigInt(view.baseline) + 1n) {
        view.baseline = frame.sequence;
        this.install(chatId, { messages: [{ ...frame, id: frame.messageId }] });
      }
      if (greater(frame.sequence, view.dismissed) && !greater(frame.sequence, view.baseline)) {
        const cursor = frame.epoch && frame.streamId && frame.room ? { epoch: frame.epoch, streamId: frame.streamId } : {};
        if (cursor.epoch) this.roomCursors.set(frame.room, cursor);
        this.send({ type: 'applied', chatId, sequence: view.baseline, ...cursor });
      } else {
        this.send({ type: 'received_message', chatId, sequence: frame.sequence });
        if (this.selected?.id === chatId && greater(frame.sequence, view.baseline) && view.loaded) {
          this.backgroundTask('live.catchUp/' + chatId, async () => {
            await timers.setTimeout(1250, undefined, { signal: this.state.signal });
            if (this.selected?.id === chatId && greater(frame.sequence, view.baseline)) await this.sync(chatId, { seen: frame.sequence });
          });
        }
      }
    } else if (type === 'subscribed' && this.selected?.id === chatId) {
      if (this.groupSubscription?.chatId === chatId) this.subscriptionOwnerUnknown = false;
      this.clearGroupSubscription();
      this.subscribedTo = chatId;
    } else if (type === 'reads_changed' && this.selected?.id === chatId) {
      this.traceRead(chatId, 'readsChanged', { stateCheckPending: this.view(chatId).readCheck !== null });
      this.recheckReads(chatId);
    } else if (type === 'message_changed' || type === 'history_changed') {
      this.backgroundTask('live.visibility/' + chatId, () => this.sync(chatId));
    } else if (type === 'pins_changed' && this.selected?.id === chatId) {
      const signal = this.liveRefreshLifetime.signal;
      const selection = this.selection;
      this.backgroundTask('live.pins/' + chatId + '/' + selection, async () => {
        try {
          await timers.setTimeout(250, undefined, { signal });
          if (this.selection !== selection || this.selected?.id !== chatId) return;
          await this.state.http.request(this.credentials, query(chatPath(chatId) + '/pins', { limit: 50 }),
            'GET', undefined, { capacitySignal: signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      });
    } else if (type === 'recovery_failed') {
      this.traceRead(chatId, 'recoveryFailed');
      this.backgroundTask('live.recovery/' + chatId, () => join([this.selected?.id === chatId ? this.sync(chatId, { primary: true }) : this.catchUp(chatId), this.reconcile()]));
    } else if (type === 'subscription_expired' && this.selected?.id === chatId) {
      this.subscribe(this.selected);
    } else if ((type === 'send_rejected' || type === 'error') && frame.requestId) {
      const record = this.state.sends.get(frame.requestId);
      if (record?.device === this) {
        const code = type === 'error' ? frame.code : frame.reason;
        const outcome = statusCodes.has(code) || rejections.has(code) ? code : 'sendRejected';
        if (record.timing) sendTiming(record, type === 'error' ? 'gatewayError' : 'sendRejected', { code: outcome });
        if (type === 'error' && retryableSendErrors.has(code)) {
          if (transientSendErrors.has(code) && record.wake) {
            record.transient = true;
            record.wake.abort();
          }
        } else record.finish(null, outcome);
      }
    }
  }

  revokeSidebarRow(id, closeSelection) {
    this.sidebarRepairs.revoke(id);
    if (closeSelection && this.forwardSelection?.destination?.id === id) {
      if (this.selected && this.selected.id !== id && this.connected) this.leaveStream(this.selected);
      this.selected = this.forwardSelection.destination;
      this.forwardSelection = null;
    }
    const chat = this.selected;
    if (chat?.id === id) {
      if (closeSelection) {
        this.endSelection();
        this.selected = null;
        this.subscribedTo = null;
        const owner = this.forwardSelection;
        if (owner) this.backgroundTask('live.forwardRestore', () => this.restoreForward(owner));
      } else {
        const key = 'sidebar.revoked/' + id + '/' + this.selection;
        if (!this.refreshes.has(key)) {
          this.markRosterDirty(chat);
          const selected = this.selectionOwner(chat);
          this.backgroundTask(key, async () => {
            while (selected()) {
              const result = await this.refreshRoster(chat, selected);
              if (result === 'superseded') continue;
              if (result === 'installed' && selected()) this.refreshPresence();
              return;
            }
          });
        }
      }
    }
    if (closeSelection) {
      this.resumeStream(id);
      this.confirmedStreams.delete(id);
    }
    if (this.phase === 'open') {
      this.refreshPresence();
      this.sidebar();
    }
  }
}
