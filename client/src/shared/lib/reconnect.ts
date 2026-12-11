const MAX_DELAY_MS = 30000
const RECONNECT_FIRST_CEILING_MS = 2000
const RETRY_FIRST_CEILING_MS = 1000
const SETTLE_MAX_MS = 1000

function ceiling(first: number, attempt: number): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), 5)
  return Math.min(first * 2 ** exponent, MAX_DELAY_MS)
}

export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  return Math.floor(random() * ceiling(RECONNECT_FIRST_CEILING_MS, attempt))
}

export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const limit = ceiling(RETRY_FIRST_CEILING_MS, attempt)
  return Math.floor(limit / 2 + (random() * limit) / 2)
}

export function settleDelay(random: () => number = Math.random): number {
  return Math.floor(random() * SETTLE_MAX_MS)
}
