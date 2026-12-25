import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { _rateLimitSize, _resetRateLimits, takeToken } from './rateLimit'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
  _resetRateLimits()
})
afterEach(() => vi.useRealTimers())

describe('takeToken', () => {
  const rule = { capacity: 3, refillPerS: 1 }

  it('lets a burst up to the capacity through, then refuses with a retry delay', () => {
    for (let i = 0; i < 3; i++) expect(takeToken('k', rule)).toEqual({ ok: true })
    expect(takeToken('k', rule)).toEqual({ ok: false, retryAfterS: 1 })
  })

  it('refills over time, never above the capacity', () => {
    for (let i = 0; i < 3; i++) takeToken('k', rule)
    vi.advanceTimersByTime(2000)
    expect(takeToken('k', rule).ok).toBe(true)
    expect(takeToken('k', rule).ok).toBe(true)
    expect(takeToken('k', rule).ok).toBe(false)
    vi.advanceTimersByTime(60_000)
    for (let i = 0; i < 3; i++) expect(takeToken('k', rule).ok).toBe(true)
    expect(takeToken('k', rule).ok).toBe(false)
  })

  it('rounds the retry delay up to whole seconds', () => {
    const slow = { capacity: 1, refillPerS: 1 / 10 }
    takeToken('s', slow)
    vi.advanceTimersByTime(3500)
    expect(takeToken('s', slow)).toEqual({ ok: false, retryAfterS: 7 })
  })

  it('keeps keys independent', () => {
    for (let i = 0; i < 3; i++) takeToken('a', rule)
    expect(takeToken('a', rule).ok).toBe(false)
    expect(takeToken('b', rule).ok).toBe(true)
  })

  it('forgets idle buckets so the map does not grow without bound', () => {
    // Forgotten sooner, a bucket that takes an hour to fill would be full again.
    const slow = { capacity: 2, refillPerS: 2 / 3600 }
    takeToken('slow', slow)
    takeToken('slow', slow)
    for (let i = 0; i < 5000; i++) takeToken(`k${i}`, rule)
    vi.advanceTimersByTime(10 * 60_000)
    takeToken('fresh', rule)
    expect(_rateLimitSize()).toBeLessThan(10)
    expect(takeToken('slow', slow).ok).toBe(false)
    vi.advanceTimersByTime(61 * 60_000)
    expect(_rateLimitSize()).toBe(0)
  })
})
