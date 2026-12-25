/**
 * The periodic rights check of ws-proxy (frontend/ws-console-rights.mts,
 * roadmap#298): one call a minute for every open console, only a refusal
 * closes, a silent or failing route keeps everything open. Loaded by Node itself, as start.mts does.
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const rights = nodeRequire(path.resolve(__dirname, '../../../ws-console-rights.mts'))

const grant = (id: string, kind = 'node') => ({ id, userId: 'u1', sid: 's1', tenantId: 'default', target: { kind }, openedAt: 0 })
const quiet = { log: vi.fn(), error: vi.fn() }

/** A watcher whose timer is driven by hand. */
function setup(check: (grants: any[]) => Promise<any>) {
  const timers: { fn: () => void; ms: number }[] = []
  const watcher = rights.createRightsWatcher({
    check: vi.fn(check),
    log: quiet,
    setTimer: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length },
    clearTimer: vi.fn(),
  })
  return { watcher, timers }
}

describe('createRightsWatcher', () => {
  it('arms one timer for the first console and none while the list is empty', () => {
    const { watcher, timers } = setup(async () => null)
    expect(timers).toHaveLength(0)
    watcher.register(grant('a'), vi.fn())
    watcher.register(grant('b'), vi.fn())
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(60_000)
    expect(rights.CHECK_INTERVAL_MS).toBe(60_000)
  })

  it('sends every grant in one call and closes only the refused ones, with their cause', async () => {
    const check = vi.fn(async () => ({
      results: { a: { verdict: 'refused', cause: 'permission_removed' }, b: { verdict: 'allowed' }, c: { verdict: 'unknown' } },
    }))
    const { watcher } = setup(check)
    const closeA = vi.fn(); const closeB = vi.fn(); const closeC = vi.fn()
    watcher.register(grant('a'), closeA)
    watcher.register(grant('b'), closeB)
    watcher.register(grant('c'), closeC)
    await watcher._round()
    expect(check).toHaveBeenCalledTimes(1)
    expect((check.mock.calls[0] as any[])[0].map((g: any) => g.id)).toEqual(['a', 'b', 'c'])
    expect(closeA).toHaveBeenCalledWith('permission_removed')
    expect(closeB).not.toHaveBeenCalled()
    expect(closeC).not.toHaveBeenCalled()
    expect(watcher.size).toBe(2)
  })

  it('closes every channel of a console sharing one grant (SPICE)', async () => {
    const { watcher } = setup(async () => ({ results: { s: { verdict: 'refused', cause: 'session_ended' } } }))
    const channels = [vi.fn(), vi.fn(), vi.fn()]
    for (const close of channels) watcher.register(grant('s', 'guest'), close)
    expect(watcher.size).toBe(1)
    await watcher._round()
    for (const close of channels) expect(close).toHaveBeenCalledWith('session_ended')
  })

  it('keeps every console open when the route throws, times out or answers nothing usable', async () => {
    for (const check of [async () => { throw new Error('ECONNREFUSED') }, async () => null, async () => 'nonsense']) {
      const { watcher } = setup(check as any)
      const close = vi.fn()
      watcher.register(grant('a'), close)
      await watcher._round()
      expect(close).not.toHaveBeenCalled()
      expect(watcher.size).toBe(1)
    }
  })

  it('rearms the timer after each round', async () => {
    const { watcher, timers } = setup(async () => ({ results: {} }))
    watcher.register(grant('a'), vi.fn())
    timers.shift()?.fn()
    await vi.waitFor(() => expect(timers).toHaveLength(1))
    expect(timers[0].ms).toBe(60_000)
  })

  it('runs the round when the timer fires', async () => {
    const check = vi.fn(async () => ({ results: { a: { verdict: 'refused', cause: 'account_disabled' } } }))
    const { watcher, timers } = setup(check)
    const close = vi.fn()
    watcher.register(grant('a'), close)
    timers[0].fn()
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith('account_disabled'))
  })

  it('splits a long list over several calls', async () => {
    const check = vi.fn(async () => ({ results: {} }))
    const { watcher } = setup(check)
    for (let i = 0; i < rights.MAX_GRANTS_PER_CALL + 1; i++) watcher.register(grant(`g${i}`), vi.fn())
    await watcher._round()
    expect(check).toHaveBeenCalledTimes(2)
    expect((check.mock.calls[1] as any[])[0]).toHaveLength(1)
  })

  it('forgets a console that ended by itself and stops the timer with the last one', async () => {
    const check = vi.fn(async () => ({ results: {} }))
    const { watcher } = setup(check)
    const stopA = watcher.register(grant('a'), vi.fn())
    const close1 = vi.fn(); const close2 = vi.fn()
    const stopS1 = watcher.register(grant('s'), close1)
    watcher.register(grant('s'), close2)
    stopA()
    stopS1()
    expect(watcher.size).toBe(1)
    stopA()
    await watcher._round()
    expect((check.mock.calls[0] as any[])[0].map((g: any) => g.id)).toEqual(['s'])
  })

  it('does not watch a console without a grant (app older than ws-proxy)', () => {
    const { watcher, timers } = setup(async () => null)
    const stop = watcher.register(undefined, vi.fn())
    watcher.register({ id: '' }, vi.fn())
    expect(watcher.size).toBe(0)
    expect(timers).toHaveLength(0)
    expect(() => stop()).not.toThrow()
  })

  it('survives a closer that throws', async () => {
    const { watcher } = setup(async () => ({ results: { a: { verdict: 'refused', cause: 'x' } } }))
    const after = vi.fn()
    watcher.register(grant('a'), () => { throw new Error('boom') })
    watcher.register(grant('a'), after)
    await watcher._round()
    expect(after).toHaveBeenCalled()
  })
})

describe('revokedReason', () => {
  it('reads a cause as a short reason, any unknown cause as a generic one', () => {
    expect(rights.revokedReason('permission_removed')).toBe('Access withdrawn: your permission was removed')
    expect(rights.revokedReason('toString')).toBe('Access withdrawn')
    expect(rights.revokedReason(undefined)).toBe('Access withdrawn')
    for (const reason of Object.values(rights.REASONS) as string[]) expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123)
  })
})

describe('httpCheck', () => {
  it('posts the grants with the internal headers and returns the answer', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ results: {} }) }))
    const check = rights.httpCheck('http://localhost:3000/api/internal/console-sessions/check', { 'X-Internal-Secret': 's' }, { fetchImpl, log: quiet })
    await expect(check([grant('a')])).resolves.toEqual({ results: {} })
    const [url, init] = fetchImpl.mock.calls[0] as any[]
    expect(url).toContain('/api/internal/console-sessions/check')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ 'X-Internal-Secret': 's' })
    expect(JSON.parse(init.body).grants[0].id).toBe('a')
    expect(init.signal).toBeDefined()
  })

  it('reads an error status or a bad body as no answer', async () => {
    const bad = rights.httpCheck('u', {}, { fetchImpl: async () => ({ ok: false, status: 500 }), log: quiet })
    await expect(bad([])).resolves.toBeNull()
    const garbled = rights.httpCheck('u', {}, { fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('x') } }), log: quiet })
    await expect(garbled([])).resolves.toBeNull()
  })
})
