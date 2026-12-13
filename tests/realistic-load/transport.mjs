import WebSocket from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { TicketAdmission } from '../features-load/tickets.mjs';
import { Histogram } from '../features-load/metrics.mjs';
import { isId, validPresenceConfig } from '../features-load/presence.mjs';
import { FrameType } from '../support/generated/socket-vocabulary.mjs';
import { PresenceWatch } from './presence-watch.mjs';
import { httpRetryDelay, randomFor, seededRandom } from './client-retry.mjs';

export { isId };

export class Fault extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export async function join(tasks) {
  const results = await Promise.allSettled(tasks);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map(result => result.value);
}

export class Measurements {
  counts = Object.create(null);
  statuses = Object.create(null);
  latencies = new Map();
  failures = Object.create(null);
  saturation = Object.create(null);
  rss = 0;
  stages = null;
  stage = null;

  freeze() { this.frozen = true; }

  startStages(stages, started = performance.now()) {
    this.stages = stages.map(stage => ({ ...stage, metrics: new Measurements() }));
    this.stageStarted = started;
  }

  current(at) {
    if (!this.stages) return null;
    const elapsed = (at ?? performance.now()) - this.stageStarted;
    return this.stages.findLast(stage => stage.atMs <= elapsed)?.metrics ?? null;
  }

  count(name, amount = 1, at) {
    if (this.frozen) return;
    this.counts[name] = (this.counts[name] ?? 0) + amount;
    this.current(at)?.count(name, amount);
  }

  status(code) {
    if (this.frozen) return;
    this.statuses[code] = (this.statuses[code] ?? 0) + 1;
    this.current()?.status(code);
  }

  observe(name, ms, at) {
    if (this.frozen) return;
    if (!this.latencies.has(name)) this.latencies.set(name, new Histogram());
    this.latencies.get(name).observe(Math.max(0, ms));
    this.current(at)?.observe(name, ms);
  }

  failure(operation, error) {
    if (this.frozen) return;
    const key = operation + '/' + (error instanceof Fault ? error.code : 'unexpected');
    const target = error instanceof Fault && generatorFaults.has(error.code) ? this.saturation : this.failures;
    target[key] = (target[key] ?? 0) + 1;
    this.current()?.failure(operation, error);
  }

  raw() {
    return {
      counts: this.counts, statuses: this.statuses, failures: this.failures, saturation: this.saturation, rss: this.rss,
      latencies: Object.fromEntries([...this.latencies].map(([name, histogram]) =>
        [name, { buckets: [...histogram.buckets], count: histogram.count, sum: histogram.sum, max: histogram.max }])),
      ...(this.stages ? { stages: this.stages.map(({ metrics, ...stage }) => ({ ...stage, metrics: metrics.raw() })) } : {}),
    };
  }

  static merge(parts) {
    const merged = new Measurements();
    const add = (target, source) => {
      for (const [key, value] of Object.entries(source ?? {})) target[key] = (target[key] ?? 0) + value;
    };
    for (const part of parts) {
      add(merged.counts, part.counts);
      add(merged.statuses, part.statuses);
      add(merged.failures, part.failures);
      add(merged.saturation, part.saturation);
      merged.rss = Math.max(merged.rss, part.rss);
      for (const [name, raw] of Object.entries(part.latencies)) {
        if (!merged.latencies.has(name)) merged.latencies.set(name, new Histogram());
        const histogram = merged.latencies.get(name);
        raw.buckets.forEach((value, index) => { histogram.buckets[index] += value; });
        histogram.count += raw.count;
        histogram.sum += raw.sum;
        histogram.max = Math.max(histogram.max, raw.max);
      }
    }
    if (parts[0]?.stages) {
      merged.stages = parts[0].stages.map(({ metrics: _metrics, ...stage }, index) =>
        ({ ...stage, metrics: Measurements.merge(parts.map(part => part.stages[index].metrics)) }));
    }
    return merged;
  }

  report() {
    return {
      counts: this.counts, httpStatuses: this.statuses, failures: this.failures, generatorSaturation: this.saturation,
      generatorRssBytes: this.rss,
      latencies: Object.fromEntries([...this.latencies].map(([name, histogram]) => [name, histogram.report()])),
      ...(this.stages ? { stages: this.stages.map(({ metrics, ...stage }) => ({ ...stage, ...metrics.report() })) } : {}),
    };
  }
}

export const isSeq = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value);
export const greater = (a, b) => BigInt(a) > BigInt(b);

export function check(condition, code = 'invalidResponse') {
  if (!condition) throw new Fault(code);
}

export function query(path, parameters) {
  return path + '?' + new URLSearchParams(parameters);
}

const sleepForAdmission = (ms, signal) => delay(Math.max(0, ms), undefined, { signal });

export const HTTP_QUEUE_WAIT_MS = 15000;
export const generatorFaults = new Set(['generatorSaturated']);

function retryBudget(path, method) {
  return method === 'GET' || (method === 'POST' && /\/(deletions|chats\/summaries)$/.test(path)) ? 3 : 0;
}

const networkCodes = new Set([
  'EADDRNOTAVAIL', 'ECONNREFUSED', 'ECONNRESET', 'EMFILE', 'ENFILE', 'ENOBUFS', 'ENOTFOUND', 'EPIPE',
  'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
]);

function networkReason(error) {
  if (error?.name === 'TimeoutError') return 'timeout';
  const code = error?.cause?.code ?? error?.code;
  if (networkCodes.has(code)) return code;
  const status = /^Unexpected server response: ([1-5][0-9]{2})$/.exec(error?.message);
  return status ? 'http' + status[1] : 'other';
}

export class Http {
  controller = new AbortController();
  inflight = 0;
  queue = [];
  random = seededRandom('http');
  queueWaitMs = HTTP_QUEUE_WAIT_MS;

  constructor(options, metrics) {
    this.options = options;
    this.metrics = metrics;
    const capacity = options.capacity ?? 1;
    this.inflightLimit = 256 * capacity;
    this.tickets = new TicketAdmission({ intervalMs: 1000 / options.ticketRate, limit: 64 * capacity, sleep: sleepForAdmission });
    this.auth = new TicketAdmission({ intervalMs: 1000 / options.authRate, limit: 32 * capacity, sleep: sleepForAdmission });
  }

  async request(session, path, method = 'GET', body, { capacitySignal, ticketPhase } = {}) {
    const signal = capacitySignal ? AbortSignal.any([this.controller.signal, capacitySignal]) : this.controller.signal;
    const ticket = path === '/auth/ws-ticket';
    const auth = path === '/auth/login' || path === '/auth/register';
    const retries = retryBudget(path, method);
    const random = randomFor(session, this.random);
    for (let failures = 0; ; failures++) {
      if (ticket || auth) {
        const started = performance.now();
        if (ticket) ticketPhase?.('ticketPacing');
        await (ticket ? this.tickets : this.auth).acquire(signal);
        if (ticket) this.metrics.observe('ticket.admission', performance.now() - started);
      }
      if (capacitySignal) signal.throwIfAborted();
      try {
        if (ticket) ticketPhase?.('ticketHttp');
        return await this.attempt(session, path, method, body, signal);
      } catch (error) {
        if (capacitySignal) signal.throwIfAborted();
        const transient = error instanceof Fault && /^(http(429|500|502|503|504)|network)$/.test(error.code);
        if (!transient || failures >= (error.code === 'http429' ? 3 : retries)) throw error;
        this.metrics.count('http.retries');
        if (ticket) ticketPhase?.('ticketBackoff');
        try {
          await delay(httpRetryDelay(failures, error.retryAfter, random), undefined, { signal });
        } catch (error) {
          if (capacitySignal) signal.throwIfAborted();
          throw error;
        }
      }
    }
  }

  async slot(signal) {
    if (this.inflight < this.inflightLimit && !this.queue.length) {
      this.inflight++;
      return;
    }
    signal.throwIfAborted();
    const started = performance.now();
    this.metrics.count('http.queued');
    const waiter = Promise.withResolvers();
    this.queue.push(waiter);
    const stop = AbortSignal.any([signal, AbortSignal.timeout(this.queueWaitMs)]);
    const abandon = () => {
      const index = this.queue.indexOf(waiter);
      if (index < 0) return;
      this.queue.splice(index, 1);
      waiter.reject(signal.aborted ? signal.reason : new Fault('generatorSaturated'));
    };
    stop.addEventListener('abort', abandon, { once: true });
    try {
      await waiter.promise;
    } finally {
      stop.removeEventListener('abort', abandon);
      this.metrics.observe('http.queueWait', performance.now() - started);
    }
  }

  release() {
    const next = this.queue.shift();
    if (next) next.resolve();
    else this.inflight--;
  }

  async attempt(session, path, method, body, signal) {
    await this.slot(signal);
    try {
      const token = session?.cookie;
      const identified = session?.userId && path !== '/auth/session' && !/^\/auth\/(login|register)$/.test(path);
      const response = await fetch(this.options.api + '/v1' + path, {
        method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers: {
          ...(token ? { cookie: token } : {}),
          ...(identified ? { 'x-messenger-user': session.userId, 'x-messenger-device': session.deviceId } : {}),
          ...(method !== 'GET' ? { origin: this.options.origin, 'x-messenger-csrf': '1' } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const status = response.status;
      this.metrics.status(status);
      if (!response.ok) {
        await response.body?.cancel();
        const error = new Fault('http' + status);
        const retry = response.headers.get('retry-after');
        if (retry) error.retryAfter = /^\d+(\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        throw error;
      }
      if (path === '/auth/login' || path === '/auth/register') {
        const cookie = response.headers.getSetCookie().find(value => /^(?:__Host-)?messenger_session=/.test(value));
        check(cookie, 'missingCookie');
        session.cookie = cookie.split(';', 1)[0];
      }
      if (status === 204) return null;
      const reader = response.body?.getReader();
      check(reader);
      const chunks = [];
      let bytes = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 2 ** 20) {
          await reader.cancel();
          throw new Fault('responseLimit');
        }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      if (error instanceof Fault || signal.aborted) throw error;
      if (error instanceof SyntaxError) throw new Fault('invalidJson');
      this.metrics.count('http.network.' + networkReason(error));
      throw new Fault('network');
    } finally {
      this.release();
    }
  }
}

const chatEvents = new Set([
  'message_saved', 'message_changed', 'reads_changed', 'history_changed', 'chat_preferences_changed',
  'pins_changed', 'subscribed', 'chat_created', 'membership_changed',
  'member_removed', 'recovery_failed', 'subscription_expired', 'chat_deleted',
]);
const knownEvents = new Set([...chatEvents, 'queued', 'send_rejected', 'error', 'presence', 'online_count', 'presence_config', 'session_revoked', 'latest', 'unsubscribed']);
const latestChannel = /^[a-z]{1,32}:[0-7][0-9A-HJKMNP-TV-Z]{25}:latest$/;
export const commandErrorsOffer = 'messenger-command-errors.v1';
export const clientCommands = new Set(Object.values(FrameType));

function validLatest(frame) {
  if (Object.keys(frame).length !== 3 || !Array.isArray(frame.items) || !frame.items.length || frame.items.length > 100) return false;
  const channels = new Set();
  for (const item of frame.items) {
    if (!item || typeof item.channel !== 'string' || !latestChannel.test(item.channel) ||
        channels.has(item.channel) || !Number.isSafeInteger(item.skipped) || item.skipped < 0 || Object.keys(item).length !== 3) return false;
    if (Object.hasOwn(item, 'stale') ? item.stale !== true : !item.data || typeof item.data !== 'object' || Array.isArray(item.data)) return false;
    channels.add(item.channel);
  }
  return true;
}

export class Socket {
  closed = false;
  controller = new AbortController();
  presenceReset = true;
  countReset = false;

  constructor(http, credentials, receive, lost) {
    Object.assign(this, { http, credentials, receive, lost });
    this.presence = new PresenceWatch(http.metrics, () => http.metrics.failure('presence.snapshot', new Fault('missing')));
  }

  get signal() { return this.controller.signal; }
  get presenceTargets() { return this.presenceReset ? null : this.presence.targets; }
  get onlineCountChat() { return this.countReset ? undefined : this.presence.countChat; }

  retire() { this.controller.abort(); }

  resetPresence() {
    this.resetPresenceWatch();
    this.resetOnlineCountWatch();
  }

  resetPresenceWatch() {
    this.presence.finish();
    this.presenceReset = true;
  }

  resetOnlineCountWatch() {
    this.countReset = true;
  }

  async open(capacitySignal, onPhase) {
    const ticket = await this.http.request(this.credentials, '/auth/ws-ticket', 'POST', undefined, { capacitySignal, ticketPhase: onPhase });
    capacitySignal?.throwIfAborted();
    check(typeof ticket?.token === 'string' && ticket.token.length <= 4096);
    check(!this.closed, 'socketClosed');
    onPhase?.('websocketUpgrade');
    const ws = new WebSocket(this.http.options.ws, ['messenger', commandErrorsOffer, `messenger-ticket.${ticket.token}`], {
      headers: { Origin: this.http.options.origin }, maxPayload: 65536, perMessageDeflate: false,
    });
    this.ws = ws;
    ws.addEventListener('message', ({ data }) => {
      if (this.closed) return;
      try {
        check(typeof data === 'string' && Buffer.byteLength(data) <= 65536, 'frameLimit');
        const frame = JSON.parse(data);
        check(frame.version === 1 && knownEvents.has(frame.type), 'frameType');
        if (chatEvents.has(frame.type)) check(isId(frame.chatId), 'frameChat');
        if (frame.type === 'presence_config') check(validPresenceConfig(frame), 'framePresenceConfig');
        if (frame.type === 'latest') check(validLatest(frame), 'frameLatest');
        if (frame.type === 'unsubscribed') check(Object.keys(frame).length === 4 && typeof frame.channel === 'string' &&
          latestChannel.test(frame.channel) && ['revoked', 'closed'].includes(frame.reason), 'frameUnsubscribed');
        if (frame.type === 'message_saved' || frame.type === 'message_changed') {
          check(isId(frame.messageId) && isId(frame.senderId) && isSeq(frame.sequence) && isSeq(frame.messageVersion), 'frameMessage');
        }
        if (frame.requestId !== undefined && frame.requestId !== null) check(isId(frame.requestId), 'frameRequest');
        if (frame.type === 'error') check(frame.command === undefined || clientCommands.has(frame.command), 'frameErrorCommand');
        const presenceFault = this.presence.receive(frame);
        check(!presenceFault, presenceFault);
        this.receive(frame);
      } catch (error) {
        this.http.metrics.failure('socket.decode', error);
      }
    });
    ws.addEventListener('close', () => {
      this.retire();
      this.presence.finish();
      if (this.closed || !this.opened) return;
      this.http.metrics.count('socket.unexpectedCloses');
      this.lost?.();
    });
    const httpSignal = this.http.controller.signal;
    await new Promise((resolve, reject) => {
      const abort = () => done(capacitySignal?.reason ?? new Fault('socketAborted'));
      const cleanup = () => {
        clearTimeout(timer);
        httpSignal.removeEventListener('abort', abort);
        capacitySignal?.removeEventListener('abort', abort);
      };
      let settled = false;
      const done = (error, reason) => {
        if (settled) return;
        settled = true;
        if (reason) this.http.metrics.count('socket.upgrade.' + reason);
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => done(new Fault('upgradeTimeout'), 'timeout'), 15000);
      httpSignal.addEventListener('abort', abort, { once: true });
      capacitySignal?.addEventListener('abort', abort, { once: true });
      ws.addEventListener('open', () => done(), { once: true });
      ws.addEventListener('error', event => done(new Fault('upgradeFailed'), networkReason(event.error)), { once: true });
      ws.addEventListener('close', () => done(new Fault('upgradeClosed'), 'closed'), { once: true });
      if (httpSignal.aborted || capacitySignal?.aborted) abort();
    });
    this.opened = true;
  }

  send(frame) {
    check(this.ws?.readyState === WebSocket.OPEN, 'socketUnavailable');
    const payload = JSON.stringify({ version: 1, ...frame });
    check(this.ws.bufferedAmount + Buffer.byteLength(payload) <= 65536, 'writerCapacity');
    this.ws.send(payload);
    this.presence.sent(frame);
    if (frame.type === 'watch_presence') this.presenceReset = false;
    if (frame.type === 'watch_online_count') this.countReset = false;
  }

  async close() {
    this.retire();
    this.presence.finish();
    this.closed = true;
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => ws.terminate(), 2000);
      ws.addEventListener('close', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.close();
    });
  }
}
