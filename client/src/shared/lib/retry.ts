export type Random = () => number

export const MAX_TIMER_DELAY_MS = 2_147_483_647

export function timerDelay(delay: number): number {
  return Math.min(Math.max(0, delay), MAX_TIMER_DELAY_MS)
}

const MAX_DELAY_MS = 30000
export const MAX_REQUEST_RETRY_AFTER_MS = MAX_DELAY_MS
const MAX_DOUBLINGS = 5
const RECONNECT_FIRST_CEILING_MS = 2000
const RETRY_FIRST_CEILING_MS = 1000
const SETTLE_MAX_MS = 1000
const REQUEST_FIRST_DELAY_MS = 500
const REQUEST_JITTER_SHARE = 0.5
const SEND_FIRST_DELAY_MS = 500
const SEND_JITTER_MS = 250
const RECONCILIATION_FIRST_DELAY_MS = 30000
const RECONCILIATION_MAX_DELAY_MS = 120000
const STATUS_POLL_SPREAD = 0.2
const QUEUED_POLL_STEP_MS = 10000
const QUEUED_POLL_MAX_MS = 30000

function ceiling(first: number, attempt: number): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), MAX_DOUBLINGS)
  return Math.min(first * 2 ** exponent, MAX_DELAY_MS)
}

export function reconnectDelay(attempt: number, random: Random = Math.random): number {
  return Math.floor(random() * ceiling(RECONNECT_FIRST_CEILING_MS, attempt))
}

export function retryDelay(attempt: number, random: Random = Math.random): number {
  const limit = ceiling(RETRY_FIRST_CEILING_MS, attempt)
  return Math.floor(limit / 2 + (random() * limit) / 2)
}

export function settleDelay(random: Random = Math.random): number {
  return Math.floor(random() * SETTLE_MAX_MS)
}

export function requestRetryDelay(
  failures: number,
  retryAfter: number,
  random: Random = Math.random,
): number {
  const base = Math.max(retryAfter, REQUEST_FIRST_DELAY_MS * 2 ** failures)
  const jittered = base + random() * (base * REQUEST_JITTER_SHARE)
  return Math.max(retryAfter, Math.min(MAX_DELAY_MS, jittered))
}

export function sendRetryDelay(failures: number, random: Random = Math.random): number {
  return Math.min(SEND_FIRST_DELAY_MS * 2 ** failures, MAX_DELAY_MS) + random() * SEND_JITTER_MS
}

export function reconciliationRetryDelay(failures: number, random: Random = Math.random): number {
  const base = Math.min(
    RECONCILIATION_FIRST_DELAY_MS * 2 ** (failures - 1),
    RECONCILIATION_MAX_DELAY_MS,
  )
  return spreadStatusPoll(base, random)
}

export function queuedPollDelay(polls: number, random: Random): number {
  return spreadStatusPoll(
    Math.min(QUEUED_POLL_STEP_MS * (Math.max(polls, 0) + 1), QUEUED_POLL_MAX_MS),
    random,
  )
}

function spreadStatusPoll(base: number, random: Random): number {
  return base * (1 - STATUS_POLL_SPREAD + random() * (STATUS_POLL_SPREAD * 2))
}
