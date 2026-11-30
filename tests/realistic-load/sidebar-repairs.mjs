import { validDateTime } from '../features-load/presence.mjs';
import { check, Fault, greater, isId, isSeq } from './transport.mjs';

const LIMIT = 100;
const messageFields = ['id', 'sequence', 'senderId', 'senderUsername', 'createdAt', 'bodyPreview', 'deleted'];
const required = ['id', 'lastSequence', 'lastMessage', 'unreadCount', 'unreadCountCapped', 'mutedForever', 'markedUnread'];
const optional = ['activityAt', 'pinnedRank', 'mutedUntil'];
const fields = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value) &&
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const validLastMessage = message => fields(message, messageFields) && isId(message.id) && isId(message.senderId) &&
  isSeq(message.sequence) && message.sequence !== '0' && typeof message.senderUsername === 'string' &&
  message.senderUsername.length > 0 && message.senderUsername.length <= 40 && validDateTime(message.createdAt) &&
  typeof message.deleted === 'boolean' && typeof message.bodyPreview === 'string' && [...message.bodyPreview].length <= 160 &&
  (message.deleted ? message.bodyPreview === '' : message.bodyPreview !== '');

function decodeSummaries(value, requested) {
  check(fields(value, ['summaries']) && Array.isArray(value.summaries) && value.summaries.length <= requested.size, 'invalidChatSummaries');
  const seen = new Set();
  for (const row of value.summaries) {
    check(fields(row, required, optional) && requested.has(row.id) && !seen.has(row.id) && isSeq(row.lastSequence) &&
      (row.lastMessage === null || validLastMessage(row.lastMessage)) &&
      Number.isInteger(row.unreadCount) && row.unreadCount >= 0 && row.unreadCount <= 256 &&
      typeof row.unreadCountCapped === 'boolean' && typeof row.markedUnread === 'boolean' && typeof row.mutedForever === 'boolean' &&
      (row.activityAt == null || validDateTime(row.activityAt)) &&
      (row.pinnedRank == null || Number.isInteger(row.pinnedRank) && row.pinnedRank >= 1 && row.pinnedRank <= 10) &&
      (row.mutedUntil == null || !row.mutedForever && validDateTime(row.mutedUntil)), 'invalidChatSummaries');
    seen.add(row.id);
  }
  return value.summaries;
}

const summaryFields = ({ lastSequence, lastMessage, unreadCount, unreadCountCapped, unreadEstimated,
  activityAt, pinnedRank, mutedUntil, mutedForever, markedUnread }) => ({
  lastSequence, lastMessage, unreadCount, unreadCountCapped, unreadEstimated, activityAt, pinnedRank, mutedUntil, mutedForever, markedUnread,
});

export class SidebarRepairs {
  pending = new Map();
  inFlight = new Map();
  rowRevisions = new WeakMap();
  revision = 0;
  directoryApplied = 0;
  directoryFence = 0;
  resetRevision = 0;
  directoryDirty = false;
  overflow = false;
  failures = 0;
  timer = null;
  flushing = false;

  constructor(device) {
    this.device = device;
  }

  get metrics() { return this.device.state.metrics; }
  get closed() { return this.device.phase === 'closed' || this.device.state.signal?.aborted; }

  row(id) {
    return this.device.directory.find(row => row.id === id);
  }

  mark(row, revision = ++this.revision) {
    this.rowRevisions.set(row, revision);
    return row;
  }

  begin() { return ++this.revision; }

  invalidate(id) {
    this.inFlight.delete(id);
    const row = this.row(id);
    if (row) this.mark(row);
  }

  drop(id) {
    this.pending.delete(id);
    this.invalidate(id);
    this.device.cancelEstimate(id);
  }

  revoke(id) {
    this.drop(id);
    this.device.directory = this.device.directory.filter(row => row.id !== id);
    this.directoryFence = this.begin();
    this.refreshDirectoryLater();
  }

  installDirectory(chats, revision) {
    if (revision < Math.max(this.directoryApplied, this.directoryFence)) return false;
    const loaded = new Map(this.device.directory.map(row => [row.id, row]));
    this.directoryApplied = revision;
    this.device.directory = chats.map(chat => {
      const existing = loaded.get(chat.id);
      loaded.delete(chat.id);
      const current = this.rowRevisions.get(existing) ?? 0;
      if (current > revision) return this.mark({ ...chat, ...summaryFields(existing) }, current);
      if (!existing || !chat.unreadEstimated) this.device.cancelEstimate(chat.id);
      return this.mark(chat, revision);
    });
    for (const id of loaded.keys()) this.drop(id);
    return true;
  }

  canInstall(row, revision) {
    return row && !this.closed && (this.rowRevisions.get(row) ?? 0) <= revision;
  }

  installSummary(summary, revision) {
    const row = this.row(summary.id);
    if (!row || this.closed) return false;
    if (!this.canInstall(row, revision) || greater(row.lastSequence, summary.lastSequence)) {
      if (greater(summary.lastSequence, row.lastSequence)) this.queue(row.id, false, summary.lastSequence);
      return false;
    }
    this.device.cancelEstimate(row.id);
    this.device.replaceRow({ id: row.id, ...summaryFields(summary) }, revision);
    return true;
  }

  refreshDirectoryLater() {
    if (this.closed) return;
    this.directoryDirty = true;
    const key = 'sidebar.directory';
    if (this.device.refreshes.has(key)) return;
    let started = false;
    void this.device.backgroundTask(key, async () => {
      started = true;
      while (this.directoryDirty && !this.closed) {
        this.directoryDirty = false;
        await this.device.refreshDirectory();
      }
    }).finally(() => {
      if (started && this.directoryDirty) this.refreshDirectoryLater();
    });
  }

  queue(id, jitter, sequence = null) {
    if (this.closed) return;
    const requested = this.inFlight.get(id);
    if (sequence !== null && requested != null && !greater(sequence, requested)) return;
    const previous = this.pending.get(id);
    if (previous === undefined && this.pending.size === LIMIT) {
      this.overflow = true;
    } else if (previous === undefined || sequence === null || previous !== null && greater(sequence, previous)) {
      this.pending.set(id, sequence);
    }
    this.schedule(jitter ? 700 + this.device.actor % 1300 : 500);
  }

  schedule(ms) {
    if (this.closed || this.timer !== null || this.flushing || !this.pending.size && !this.overflow) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushing = true;
      void this.device.backgroundTask('sidebar.summary', () => this.flush()).finally(() => {
        this.flushing = false;
        this.schedule(this.failures ? Math.min(30_000, 1000 * 2 ** (this.failures - 1)) : 700 + this.device.actor % 1300);
      });
    }, ms);
    this.timer.unref?.();
  }

  async flush() {
    if (this.closed) return;
    const fallback = this.overflow;
    const revision = this.begin();
    try {
      if (fallback) {
        this.overflow = false;
        this.metrics.count('sidebar.summaryOverflow');
        await this.device.refreshDirectory();
      } else {
        const chatIds = [];
        for (const [id, sequence] of this.pending) {
          const row = this.row(id);
          if (row && (sequence === null || greater(sequence, row.lastSequence))) {
            this.inFlight.set(id, sequence);
            chatIds.push(id);
          }
        }
        this.pending.clear();
        if (chatIds.length) {
          this.metrics.count('sidebar.summaryBatches');
          this.metrics.count('sidebar.summaryRequested', chatIds.length);
          const result = await this.device.change('/chats/summaries', 'POST', { chatIds });
          for (const summary of decodeSummaries(result, new Set(chatIds))) {
            if (this.inFlight.delete(summary.id) && this.installSummary(summary, revision)) this.metrics.count('sidebar.summaryRepaired');
          }
        }
      }
      this.failures = 0;
    } catch (error) {
      if (this.closed || revision < this.resetRevision) return;
      if (error instanceof Fault && /^(network|http(429|500|502|503|504)|httpCapacity)$/.test(error.code)) {
        if (!fallback && !this.inFlight.size && !this.pending.size && !this.overflow) return;
        this.failures++;
        this.metrics.count('sidebar.summaryRetry');
        if (fallback) this.overflow = true;
        for (const [id, sequence] of this.inFlight) {
          this.inFlight.delete(id);
          this.queue(id, false, sequence);
        }
      } else {
        this.failures = 0;
        if (fallback || this.inFlight.size) this.metrics.failure('sidebar.summary', error);
      }
    } finally {
      this.inFlight.clear();
    }
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
    this.inFlight.clear();
    this.directoryDirty = this.overflow = false;
    this.failures = 0;
    this.directoryFence = this.resetRevision = this.begin();
  }
}
