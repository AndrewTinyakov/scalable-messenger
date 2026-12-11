import { setTimeout as delay } from 'node:timers/promises';
import { ulid } from '../support/fixtures.mjs';
import { sendTiming } from './send-timings.mjs';
import { check, Fault } from './transport.mjs';
import { queuedPollDelay, SEND_CONFIRMATION_RESENDS, SEND_CONFIRMATION_WINDOW_MS, sendBackoff, statusBackoff } from './client-retry.mjs';

const CONFIRMATION_MS = 8000;

export const transientSendErrors = new Set(['RATE_LIMITED', 'ROOM_LIMIT', 'DEPENDENCY_UNAVAILABLE', 'PUBLISH_FAILED']);
const transientStatusFailure = error => error instanceof Fault && /^(http(429|500|502|503|504)|network)$/.test(error.code);

export const retryableSendErrors = new Set([...transientSendErrors, 'PUBLISH_UNKNOWN']);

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
  const prepareReply = typeof payload === 'function' ? payload : null;
  let prepared = prepareReply ? null : { ...payload };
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
  if (prepareReply && !socketWaitTimedOut && (!needsInitialSocket || performance.now() < deadline)) {
    prepared = await prepareReply();
    check(!signal.aborted, 'socketClosed');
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
  const windowEnd = sent + (state.sendWindowMs ?? SEND_CONFIRMATION_WINDOW_MS);
  const trafficEnd = state.started + (state.plan.profile.durationMs ?? Infinity);
  const queuedCutoff = trafficEnd;
  const random = device.random ?? Math.random;
  let failures = 0;
  let resends = 0;
  let statusFailures = 0;
  const reconcile = async (deadline = windowEnd) => {
    for (;;) {
      try {
        return await device.reconcile(record);
      } catch (error) {
        if (signal.aborted && !record.queued) preWrite?.finish('noWrite', 'socketClosed');
        const wait = transientStatusFailure(error) ? statusBackoff(++statusFailures, random) : Infinity;
        if (signal.aborted || performance.now() + wait >= deadline) throw error;
        state.metrics.count('send.statusBackoffs');
        await delay(wait, undefined, { signal });
        if (performance.now() >= deadline) throw error;
      }
    }
  };
  const sleep = async ms => {
    const wake = new AbortController();
    record.wake = wake;
    const interrupted = AbortSignal.any([signal, wake.signal]);
    try {
      await delay(ms, undefined, { signal: interrupted });
    } catch (error) {
      if (!interrupted.aborted) throw error;
    } finally {
      record.wake = null;
    }
  };
  const awaitCutoff = async () => {
    await sleep(Math.max(0, queuedCutoff - performance.now()));
    if (pending()) state.metrics.count('send.queuedUnresolvedAtCutoff');
  };
  const pollQueued = async () => {
    for (let polls = 0; pending(); polls++) {
      const wait = queuedPollDelay(polls, random);
      if (performance.now() + wait >= queuedCutoff) return awaitCutoff();
      await sleep(wait);
      if (!pending()) return;
      if (performance.now() >= queuedCutoff) return awaitCutoff();
      state.metrics.count('send.queuedPolls');
      let result;
      try {
        result = await reconcile(queuedCutoff);
      } catch (error) {
        if (signal.aborted) return;
        if (!transientStatusFailure(error)) throw error;
        return awaitCutoff();
      }
      if (result !== 'UNKNOWN') return;
    }
  };
  for (let attempt = 1; pending(); attempt++) {
    record.transient = false;
    await sendAttempt(socket, record, frame, signal, state.metrics, attempt, preWrite);
    if (!pending()) break;
    if (record.queued) {
      await pollQueued();
      break;
    }
    let backoff = 0;
    if (record.transient) {
      backoff = sendBackoff(++failures, random);
      if (performance.now() + backoff >= windowEnd) {
        state.metrics.count('send.windowExpired');
        break;
      }
      state.metrics.count('send.transientBackoffs');
    } else {
      let result;
      try {
        result = await reconcile();
      } catch (error) {
        if (signal.aborted && record.queued) break;
        throw error;
      }
      if (!pending() || result !== 'UNKNOWN') break;
      if (record.queued) {
        await pollQueued();
        break;
      }
      if (resends >= SEND_CONFIRMATION_RESENDS) break;
      resends++;
    }
    const recovery = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(windowEnd - performance.now())))]);
    if (backoff) {
      try {
        await delay(backoff, undefined, { signal: recovery });
      } catch (error) {
        if (!recovery.aborted) throw error;
      }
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
  if (signal.aborted && !record.queued) preWrite?.finish('noWrite', 'socketClosed');
  if (record.saved) return record.saved;
  if (record.queued && !record.rejected) return null;
  throw new Fault(record.rejected ?? 'sendPending');
}
