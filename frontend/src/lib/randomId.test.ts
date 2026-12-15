import { afterEach, describe, expect, it, vi } from 'vitest'

import { randomId } from './randomId'

// The idempotency key the provision route accepts (route.ts).
const IDEMPOTENCY_KEY = /^[A-Za-z0-9-]{8,64}$/

afterEach(() => vi.unstubAllGlobals())

describe('randomId', () => {
  it('uses randomUUID in a secure context', () => {
    vi.stubGlobal('crypto', { randomUUID: () => '11111111-2222-4333-8444-555555555555', getRandomValues: vi.fn() })

    expect(randomId()).toBe('11111111-2222-4333-8444-555555555555')
  })

  it('works without randomUUID, as over plain HTTP: 16 random bytes in hex', () => {
    const getRandomValues = vi.fn((a: Uint8Array) => a.fill(0xab))
    vi.stubGlobal('crypto', { getRandomValues })

    const id = randomId()

    expect(getRandomValues).toHaveBeenCalledOnce()
    expect(id).toBe('ab'.repeat(16))
    expect(id).toMatch(IDEMPOTENCY_KEY)
  })

  it('gives a key the provision route accepts with the real crypto too', () => {
    expect(randomId()).toMatch(IDEMPOTENCY_KEY)
    expect(randomId()).not.toBe(randomId())
  })
})
