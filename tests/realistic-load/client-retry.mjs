import { createHash } from 'node:crypto';

export const SEND_CONFIRMATION_WINDOW_MS = 60000;
export const SEND_CONFIRMATION_RESENDS = 3;
const MAX_SEND_FAILURES = 6;
const HTTP_RETRY_CAP_MS = 30000;
const RECONNECT_FIRST_CEILING_MS = 2000;
const RECONNECT_CEILING_MS = 30000;
const SETTLE_MAX_MS = 1000;
const QUEUED_POLL_STEP_MS = 10000;
const QUEUED_POLL_MAX_MS = 30000;

export function seededRandom(...parts) {
  let state = createHash('sha256').update(parts.join('/')).digest().readUInt32BE();
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const randoms = new WeakMap();

export function assignRandom(owner, random) {
  randoms.set(owner, random);
  return random;
}

export function randomFor(owner, fallback) {
  return (owner && typeof owner === 'object' && randoms.get(owner)) || fallback;
}

export function sendBackoff(failures, random) {
  const capped = Math.min(failures, MAX_SEND_FAILURES);
  return Math.min(500 * 2 ** capped, 30000) + random() * 250;
}

export function httpRetryDelay(failures, retryAfterMs, random) {
  const base = Math.max(Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : 0, 500 * 2 ** failures);
  return Math.min(HTTP_RETRY_CAP_MS, base + random() * base / 2);
}

export function reconnectDelay(attempt, random) {
  const exponent = Math.min(Math.max(attempt - 1, 0), 5);
  const ceiling = Math.min(RECONNECT_FIRST_CEILING_MS * 2 ** exponent, RECONNECT_CEILING_MS);
  return Math.floor(random() * ceiling);
}

export function settleDelay(random) {
  return Math.floor(random() * SETTLE_MAX_MS);
}

export function statusBackoff(failures, random) {
  return Math.min(30000 * 2 ** (failures - 1), 120000) * (0.8 + random() * 0.4);
}

export function queuedPollDelay(polls, random) {
  return Math.min(QUEUED_POLL_STEP_MS * (polls + 1), QUEUED_POLL_MAX_MS) * (0.8 + random() * 0.4);
}
