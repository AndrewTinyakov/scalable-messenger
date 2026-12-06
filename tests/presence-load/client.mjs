import WebSocket from 'ws';

export class Client {
  socket = null;
  open = false;
  timers = new Set();

  constructor({ index, plan, watch, url, origin, ticket, hub }) {
    Object.assign(this, { index, plan, watch, url, origin, ticket, hub });
    this.expected = new Set(watch.subjects);
    this.reset();
  }

  reset() {
    this.known = new Map();
    this.readyAt = null;
    this.awaitingCount = Boolean(this.watch.group);
    this.denied = new Set();
    this.closing = false;
  }

  get ready() {
    return this.open && this.known.size === this.expected.size && !this.awaitingCount;
  }

  connect() {
    const socket = new WebSocket(this.url, ['messenger', `messenger-ticket.${this.ticket()}`], {
      headers: { Origin: this.origin }, perMessageDeflate: false, maxPayload: 1 << 20, handshakeTimeout: 15_000,
    });
    this.socket = socket;
    this.reset();
    const started = performance.now();
    return new Promise(resolve => {
      socket.once('open', () => {
        this.open = true;
        this.openedAt = performance.now();
        this.hub.opened(this, this.openedAt - started);
        const { subjects, group } = this.watch;
        this.send({ type: 'watch_presence', version: 1, reset: true, add: subjects.map(subject => this.plan.users[subject].id) });
        if (group) this.after(1000, () => this.send({ type: 'watch_online_count', version: 1, chatId: group.id }));
        resolve(true);
      });
      socket.on('message', data => this.receive(data));
      socket.on('error', error => this.hub.socketError(this, error));
      socket.once('close', code => {
        const wasOpen = this.open;
        this.open = false;
        this.clearTimers();
        if (this.socket === socket) this.socket = null;
        this.hub.closed(this, code, this.closing, wasOpen);
        resolve(false);
      });
    });
  }

  close(code = 1000) {
    if (!this.socket) return Promise.resolve();
    const socket = this.socket;
    this.closing = true;
    return new Promise(resolve => {
      socket.once('close', () => resolve());
      socket.close(code);
    });
  }

  terminate() {
    this.closing = true;
    this.socket?.terminate();
  }

  setActive(active) {
    this.send({ type: 'activity', version: 1, active, visible: true });
  }

  send(frame) {
    if (this.open) this.socket.send(JSON.stringify(frame));
  }

  after(ms, action) {
    const timer = setTimeout(() => { this.timers.delete(timer); action(); }, ms);
    timer.unref();
    this.timers.add(timer);
  }

  clearTimers() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  receive(data) {
    const now = performance.now();
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      this.hub.count('frames.invalidJson');
      return;
    }
    this.hub.frame(this, frame, data.length);
    if (frame.type === 'online_count') this.awaitingCount = false;
    if (frame.type === 'presence') {
      const entries = [
        ...frame.statuses.map(status => [status.userId, status.online]),
        ...(frame.unavailable ?? []).map(id => [id, undefined]),
      ];
      for (const [userId, online] of entries) {
        const subject = this.hub.userIndex(userId);
        if (subject === undefined || !this.expected.has(subject)) {
          if (online === undefined) this.denied.add(userId);
          this.hub.count(online === undefined ? 'presence.denied' : 'presence.unexpectedSubject');
          continue;
        }
        this.hub.count('presence.statuses');
        if (online === undefined) {
          this.known.delete(subject);
          continue;
        }
        const prior = this.known.get(subject);
        if (prior === online) continue;
        this.known.set(subject, online);
        this.hub.status(this, subject, online, prior, now);
      }
    }
    if (this.readyAt === null && this.ready) {
      this.readyAt = now;
      this.hub.ready(this, now - this.openedAt);
    }
  }
}
