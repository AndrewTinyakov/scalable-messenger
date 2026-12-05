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

async function sendAttempt(socket, record, frame, signal, metrics, attempt, preWrite) {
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
      preWrite?.refuseWrite(error.code);
      metrics.failure('send.write', error);
      return;
    }
    preWrite?.finish('firstWrite');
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

export async function deliverSend(state, device, due, chatId, payload, expected, startedDisconnected = false, preWrite) {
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
    const stopWatching = preWrite?.watchConnection(device, wait, deadline);
    try {
      while (!device.connected && !wait.aborted && performance.now() < deadline) {
        await device.waitForConnection(wait);
      }
    } finally {
      stopWatching?.();
    }
    const now = performance.now();
    state.metrics.observe('send.initialSocketWait', now - started);
    check(!signal.aborted, 'socketClosed');
    socketWaitTimedOut = wait.aborted;
  }
  const sent = performance.now();
  if (socketWaitTimedOut || ((startedDisconnected || needsInitialSocket) && sent >= deadline)) {
    state.metrics.count('send.initialSocketTimeouts');
    preWrite?.finish('noWrite', 'initialSocketDeadline', sent);
    throw new Fault('socketUnavailable');
  }
  preWrite?.transition('write', sent);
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
    await sendAttempt(socket, record, frame, signal, state.metrics, attempt, preWrite);
    if (!pending()) break;
    let result;
    try {
      result = await device.reconcile(record);
    } catch (error) {
      if (signal.aborted) preWrite?.finish('noWrite', 'socketClosed');
      throw error;
    }
    if (!pending() || result !== 'UNKNOWN' || attempt === MAX_ATTEMPTS) break;
    const recovery = AbortSignal.any([signal, AbortSignal.timeout(CONFIRMATION_MS)]);
    try {
      await delay(RETRY_DELAY_MS, undefined, { signal: recovery });
    } catch (error) {
      if (!recovery.aborted) throw error;
    }
    const stopWatching = !device.connected ? preWrite?.watchConnection(device, recovery) : undefined;
    try {
      await device.waitForConnection(recovery);
    } finally {
      stopWatching?.();
    }
    if (recovery.aborted) {
      preWrite?.finish('noWrite', signal.aborted ? 'socketClosed' : 'recoveryDeadline');
      break;
    }
    if (!pending()) break;
    preWrite?.transition('write');
    socket = device.requireSocket();
  }
  if (signal.aborted) preWrite?.finish('noWrite', 'socketClosed');
  if (!record.saved) throw new Fault(record.rejected ?? 'sendPending');
  return record.saved;
}
