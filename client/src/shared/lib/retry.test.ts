import { describe, expect, it } from 'vitest'
import {
  MAX_TIMER_DELAY_MS,
  queuedPollDelay,
  reconciliationRetryDelay,
  reconnectDelay,
  requestRetryDelay,
  retryDelay,
  sendRetryDelay,
  settleDelay,
  timerDelay,
} from './retry'

describe('WebSocket reconnect delay', () => {
  it('draws from zero up to a ceiling that starts at two seconds and caps at thirty', () => {
    expect(reconnectDelay(1, () => 0)).toBe(0)
    expect(reconnectDelay(1, () => 0.999)).toBe(1998)
    expect(reconnectDelay(2, () => 0.5)).toBe(2000)
    expect(reconnectDelay(4, () => 0.999)).toBe(15984)
    expect(reconnectDelay(5, () => 0.999)).toBe(29970)
    expect(reconnectDelay(100, () => 0.999)).toBe(29970)
  })
})

describe('in-session retry delay', () => {
  it('keeps half of a ceiling that starts at one second and caps at thirty', () => {
    expect(retryDelay(1, () => 0)).toBe(500)
    expect(retryDelay(1, () => 0.999)).toBe(999)
    expect(retryDelay(2, () => 0)).toBe(1000)
    expect(retryDelay(6, () => 0)).toBe(15000)
    expect(retryDelay(100, () => 0.999)).toBeLessThan(30000)
  })
})

describe('reconnect settle delay', () => {
  it('spreads announcements of a reconnected socket across one second', () => {
    expect(settleDelay(() => 0)).toBe(0)
    expect(settleDelay(() => 0.5)).toBe(500)
    expect(settleDelay(() => 0.999)).toBe(999)
  })
})

describe('HTTP request retry delay', () => {
  it('adds up to half again above the larger of Retry-After and the exponential wait', () => {
    expect(requestRetryDelay(0, 1000, () => 0)).toBe(1000)
    expect(requestRetryDelay(0, 1000, () => 0.5)).toBe(1250)
    expect(requestRetryDelay(0, 1000, () => 1)).toBe(1500)
    expect(requestRetryDelay(2, 1000, () => 0)).toBe(2000)
    expect(requestRetryDelay(2, 1000, () => 1)).toBe(3000)
    expect(requestRetryDelay(1, 0, () => 0.5)).toBe(1250)
    expect(requestRetryDelay(6, 0, () => 1)).toBe(30000)
    expect(requestRetryDelay(0, 25000, () => 1)).toBe(30000)
  })

  it('never waits less than a Retry-After above the cap', () => {
    expect(requestRetryDelay(0, 45000, () => 0)).toBe(45000)
    expect(requestRetryDelay(6, 45000, () => 1)).toBe(45000)
    expect(requestRetryDelay(0, 30000, () => 1)).toBe(30000)
  })
})

describe('send retry delay', () => {
  it('doubles from one second, caps at thirty and adds up to a quarter second', () => {
    expect(sendRetryDelay(1, () => 0)).toBe(1000)
    expect(sendRetryDelay(1, () => 1)).toBe(1250)
    expect(sendRetryDelay(3, () => 0.5)).toBe(4125)
    expect(sendRetryDelay(6, () => 0)).toBe(30000)
  })
})

describe('send reconciliation retry delay', () => {
  it('doubles from thirty seconds to two minutes and spreads twenty percent either side', () => {
    expect(reconciliationRetryDelay(1, () => 0)).toBeCloseTo(24000)
    expect(reconciliationRetryDelay(1, () => 1)).toBeCloseTo(36000)
    expect(reconciliationRetryDelay(2, () => 0.5)).toBeCloseTo(60000)
    expect(reconciliationRetryDelay(5, () => 0.5)).toBeCloseTo(120000)
  })
})

describe('queued send poll delay', () => {
  it('steps linearly from ten to thirty seconds and spreads twenty percent either side', () => {
    expect(queuedPollDelay(0, () => 0.5)).toBeCloseTo(10000)
    expect(queuedPollDelay(0, () => 0)).toBeCloseTo(8000)
    expect(queuedPollDelay(0, () => 1)).toBeCloseTo(12000)
    expect(queuedPollDelay(1, () => 0.5)).toBeCloseTo(20000)
    expect(queuedPollDelay(2, () => 0.9)).toBeCloseTo(34800)
    expect(queuedPollDelay(7, () => 0.5)).toBeCloseTo(30000)
  })
})

describe('timerDelay', () => {
  it('keeps delays within the browser timer range', () => {
    expect(timerDelay(-5)).toBe(0)
    expect(timerDelay(1500)).toBe(1500)
    expect(timerDelay(30 * 24 * 60 * 60 * 1000)).toBe(MAX_TIMER_DELAY_MS)
  })
})
