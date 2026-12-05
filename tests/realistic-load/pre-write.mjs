import { Fault } from './transport.mjs';

export class PreWrite {
  elapsed = new Map();
  finished = false;

  constructor(metrics, type, due, started = performance.now(), phase = 'preparation') {
    Object.assign(this, { metrics, prefix: 'send.preWrite.' + type, due, started, phase });
    if (started > due) this.elapsed.set('scheduler', started - due);
  }

  transition(phase, now = performance.now()) {
    if (this.finished || phase === this.phase) return;
    this.addElapsed(now);
    this.phase = phase;
    this.started = now;
  }

  addElapsed(now) {
    this.elapsed.set(this.phase, (this.elapsed.get(this.phase) ?? 0) + now - this.started);
  }

  watchConnection(device, signal, deadline = Infinity) {
    if (this.finished || signal.aborted || performance.now() >= deadline) return undefined;
    return device.observeConnection((phase, now) => {
      if (!signal.aborted && now < deadline) this.transition(phase, now);
    });
  }

  refuseWrite(code) {
    if (this.finished) return;
    this.refusedWrite = code;
    this.transition('recovery');
  }

  withoutWrite(error) {
    if (this.finished) return;
    const code = error instanceof Fault ? error.code : undefined;
    const socketFailed = code === 'socketClosed' || code === 'socketUnavailable';
    const preparationFailed = error !== undefined && this.phase === 'preparation';
    const reason = socketFailed ? code : this.refusedWrite ?? (preparationFailed ? 'preparationFailed' : 'unknown');
    this.finish('noWrite', reason);
  }

  finish(outcome, reason, now = performance.now()) {
    if (this.finished) return;
    this.addElapsed(now);
    this.finished = true;
    const key = this.prefix + '.' + outcome;
    this.metrics.count(key, 1, now);
    if (reason) this.metrics.count(key + '.' + reason + '.' + this.phase, 1, now);
    this.metrics.observe(key + '.dueToOutcome', now - this.due, now);
    for (const [phase, elapsed] of this.elapsed) this.metrics.observe(key + '.' + phase, elapsed, now);
  }
}
