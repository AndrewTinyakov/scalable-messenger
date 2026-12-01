import { setTimeout as delay } from 'node:timers/promises';
import { ulid } from '../support/fixtures.mjs';
import { sendTiming } from './send-timings.mjs';
import { check, Fault } from './transport.mjs';

const CONFIRMATION_MS = 8000;
const RETRY_DELAY_MS = 250;
const MAX_ATTEMPTS = 2;

export const retryableSendErrors = new Set([
  'RATE_LIMITED', 'ROOM_LIMIT', 'DEPENDENCY_UNAVAILABLE', 'PUBLISH_FAILED', 'PUBLISH_UNKNOWN',
]);

async function sendAttempt(socket, record, frame, signal, metrics, attempt) {
  record.attempt = attempt;
  const retry = attempt > 1;
  const wake = new AbortController();
  record.wake = wake;
  try {
    try {
      socket.send(frame);
    } catch (error) {
      sendTiming(record, 'sendError', { code: error instanceof Fault ? error.code : 'unexpected' });
      if (!(error instanceof Fault) || !['socketUnavailable', 'writerCapacity'].includes(error.code)) throw error;
      metrics.failure('send.write', error);
      return;
    }
    metrics.count('send.wireAttempts');
    if (retry) metrics.count('send.retries');
    sendTiming(record, retry ? 'retry' : 'send');
    const interrupted = AbortSignal.any([signal, wake.signal, ...(socket.signal ? [socket.signal] : [])]);
    await delay(CONFIRMATION_MS, undefined, { signal: interrupted }).then(
      () => metrics.count('send.confirmationTimeouts'),
      error => { if (!interrupted.aborted) throw error; },
    );
  } finally {
    record.wake = null;
  }
}

export async function deliverSend(state, device, due, chatId, payload, expected, startedDisconnected = false) {
  const signal = AbortSignal.any([state.signal, device.sendLifetime.signal]);
  check(!signal.aborted, 'socketClosed');
  const requestId = ulid();
  const prepared = { ...payload };
  const group = state.roster.get(chatId)?.kind === 'GROUP';
  const lifecycles = new Map(expected.map(recipient => [recipient, group ? recipient.selection : recipient.connection]));
  const needsInitialSocket = !device.connected;
  const deadline = due + CONFIRMATION_MS;
  let socketWaitTimedOut = false;
  if (needsInitialSocket) {
    const started = performance.now();
    const wait = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(deadline - started)))]);
    while (!device.connected && !wait.aborted && performance.now() < deadline) {
      await device.waitForConnection(wait);
    }
    const now = performance.now();
    state.metrics.observe('send.initialSocketWait', now - started);
    check(!signal.aborted, 'socketClosed');
    socketWaitTimedOut = wait.aborted;
  }
  const sent = performance.now();
  if (socketWaitTimedOut || ((startedDisconnected || needsInitialSocket) && sent >= deadline)) {
    state.metrics.count('send.initialSocketTimeouts');
    throw new Fault('socketUnavailable');
  }
  let socket = device.requireSocket();
  const body = prepared.forwardFromMessageId ? prepared.body : state.stamped(prepared.body);
  const frame = Object.freeze({ type: 'send', requestId, ...prepared, body });
  const lag = Math.max(0, performance.now() - due);
  state.metrics.observe('send.wireSchedulingLag', lag);
  if (lag > state.plan.profile.timing.lagLimitMs) state.metrics.count('lagExceeded');
  const record = {
    requestId, device, chatId, expected, received: new Map(), group, lifecycles,
    sent, body: frame.body,
    finish: (_message, rejected) => {
      device.pendingSends.delete(record);
      if (rejected) {
        if (record.saved) (state.acceptingEvents === false ? state.verificationMetrics : state.metrics).count('correctness.conflictingTerminal');
        record.rejected = rejected;
      }
      record.wake?.abort();
    },
  };
  state.sendTimings.start(record, state.started);
  state.sends.set(requestId, record);
  device.pendingSends.add(record);
  const pending = () => !record.saved && !record.rejected && !signal.aborted;
  for (let attempt = 1; pending() && attempt <= MAX_ATTEMPTS; attempt++) {
    await sendAttempt(socket, record, frame, signal, state.metrics, attempt);
    if (!pending()) break;
    const result = await device.reconcile(record);
    if (!pending() || result !== 'UNKNOWN' || attempt === MAX_ATTEMPTS) break;
    const recovery = AbortSignal.any([signal, AbortSignal.timeout(CONFIRMATION_MS)]);
    try {
      await delay(RETRY_DELAY_MS, undefined, { signal: recovery });
    } catch (error) {
      if (!recovery.aborted) throw error;
    }
    await device.waitForConnection(recovery);
    if (recovery.aborted || !pending()) break;
    socket = device.requireSocket();
  }
  if (!record.saved) throw new Fault(record.rejected ?? 'sendPending');
  return record.saved;
}
