import { describe, expect, it } from 'vitest'
import { reconnectDelay, retryDelay, settleDelay } from './reconnect'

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
