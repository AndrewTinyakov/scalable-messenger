import { validOnlineCount, validPresence } from '../features-load/presence.mjs';

const SNAPSHOT_SAMPLE = 3;
const SNAPSHOT_TIMEOUT_MS = 5000;

export class PresenceWatch {
  targets = new Map();
  watchedUsers = new Set();
  watchedCounts = new Set();
  countChat = null;
  visible = true;
  sampled = false;
  snapshot = null;

  constructor(metrics, missing) {
    Object.assign(this, { metrics, missing });
  }

  sent(frame, now = performance.now()) {
    this.checkDeadline(now);
    if (frame.type === 'activity') {
      if (frame.visible === this.visible) return;
      this.visible = frame.visible;
      if (this.snapshot && !this.visible) {
        this.snapshot.remaining = this.snapshot.deadline - now;
        this.snapshot.deadline = Infinity;
        clearTimeout(this.timer);
      }
      if (this.visible) this.schedule(now);
    } else if (frame.type === 'watch_online_count') {
      this.metrics.count('presence.onlineCountWatchFrames');
      this.countChat = frame.chatId ?? null;
      if (this.countChat) this.watchedCounts.add(this.countChat);
    } else if (frame.type === 'watch_presence') {
      this.metrics.count('presence.watchFrames');
      const add = new Set(frame.add);
      if (frame.reset) {
        this.finish(now);
        this.sampled = false;
      }
      const sample = this.sampled ? [] : [...add].filter(id => !this.watchedUsers.has(id)).slice(0, SNAPSHOT_SAMPLE);
      if (frame.reset && add.size && !sample.length) this.metrics.count('presence.snapshotUnverifiable');
      for (const id of frame.reset ? this.targets.keys() : frame.remove ?? []) {
        if (add.has(id)) continue;
        this.targets.delete(id);
        this.settleTarget(id, 'Interrupted');
      }
      for (const id of add) {
        this.watchedUsers.add(id);
        if (frame.reset || !this.targets.has(id)) this.targets.set(id, undefined);
      }
      if (sample.length) {
        this.sampled = true;
        this.snapshot = { pending: new Set(sample), remaining: SNAPSHOT_TIMEOUT_MS, deadline: Infinity };
        this.metrics.count('presence.snapshotChecks');
        if (this.visible) this.schedule(now);
      }
    }
  }

  receive(frame, now = performance.now()) {
    if (frame.type === 'online_count') {
      if (!validOnlineCount(frame)) return 'frameOnlineCount';
      if (!this.watchedCounts.has(frame.chatId)) return 'unwatchedOnlineCount';
      this.metrics.count('presence.onlineCountFrames');
      if (frame.chatId !== this.countChat) this.metrics.count('presence.lateOnlineCountFrames');
    } else if (frame.type === 'error' && frame.code === 'RATE_LIMITED') {
      this.metrics.count(frame.requestId ? 'socket.rateLimitErrorsWithRequest' : 'socket.rateLimitErrorsWithoutRequest');
    } else if (frame.type === 'presence') {
      if (!validPresence(frame)) return 'framePresence';
      const unavailable = frame.unavailable ?? [];
      const ids = [...frame.statuses.map(status => status.userId), ...unavailable];
      if (ids.some(id => !this.watchedUsers.has(id))) return 'unwatchedPresence';
      this.checkDeadline(now);
      this.metrics.count('presence.frames');
      const stale = ids.filter(id => !this.targets.has(id)).length;
      if (stale) this.metrics.count('presence.staleTargets', stale);
      if (stale && stale === ids.length) this.metrics.count('presence.lateFrames');
      for (const { userId, online, lastSeen } of frame.statuses) {
        if (!this.targets.has(userId)) continue;
        const prior = this.targets.get(userId);
        this.targets.set(userId, lastSeen === undefined ? online : undefined);
        if (lastSeen === undefined && prior !== undefined && prior !== online) this.metrics.count('presence.transitions');
        this.settleTarget(userId, 'Passed');
      }
      for (const id of unavailable) {
        if (!this.targets.has(id)) continue;
        this.targets.set(id, undefined);
        this.metrics.count('presence.unavailableTargets');
        this.settleTarget(id, 'Unavailable');
      }
    }
    return null;
  }

  settleTarget(id, outcome) {
    const snapshot = this.snapshot;
    if (!snapshot?.pending.delete(id)) return;
    if (outcome !== 'Passed') {
      snapshot[outcome] = true;
      this.metrics.count('presence.snapshot' + outcome + 'Targets');
    }
    if (!snapshot.pending.size) this.complete(snapshot.Interrupted ? 'Interrupted' : snapshot.Unavailable ? 'Unavailable' : 'Passed');
  }

  schedule(now) {
    if (!this.snapshot) return;
    const deadline = now + this.snapshot.remaining;
    this.snapshot.deadline = deadline;
    this.timer = setTimeout(() => this.checkDeadline(Math.max(performance.now(), deadline)), Math.ceil(this.snapshot.remaining));
    this.timer.unref();
  }

  checkDeadline(now = performance.now()) {
    if (!this.snapshot || now < this.snapshot.deadline) return;
    this.complete('Missing');
    this.missing();
  }

  complete(outcome) {
    clearTimeout(this.timer);
    this.snapshot = null;
    this.metrics.count('presence.snapshot' + outcome);
  }

  finish(now = performance.now()) {
    this.checkDeadline(now);
    if (this.snapshot) {
      this.metrics.count('presence.snapshotInterruptedTargets', this.snapshot.pending.size);
      this.complete('Interrupted');
    }
  }
}
