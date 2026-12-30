/**
 * roadmap#285: every PVE write of the VDI reconciler goes through one queue,
 * capped per node (lab: a burst of 50 clones failed 8 % and froze the API for
 * 7 s, a cap of 2 failed none) and retried on a storage lock timeout or a
 * dropped connection.
 */
import { describe, expect, it } from 'vitest'

import { isRetryablePveError, runCapped } from './pveQueue'

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms))

function job(node: string, live: Map<string, number>, peak: Map<string, number>, run: () => Promise<string> = async () => 'ok') {
  return {
    node,
    run: async () => {
      live.set(node, (live.get(node) ?? 0) + 1)
      peak.set(node, Math.max(peak.get(node) ?? 0, live.get(node)!))
      try {
        await tick()
        return await run()
      } finally {
        live.set(node, live.get(node)! - 1)
      }
    },
  }
}

const opts = { perNode: 2, retries: 3, backoffMs: [1, 1, 1], isRetryable: isRetryablePveError }

describe('runCapped', () => {
  it('never runs more than the cap on one node', async () => {
    const live = new Map<string, number>(), peak = new Map<string, number>()
    const r = await runCapped(Array.from({ length: 7 }, () => job('pve1', live, peak)), opts)
    expect(peak.get('pve1')).toBe(2)
    expect(r.every(x => x?.status === 'fulfilled')).toBe(true)
  })

  it('runs two nodes side by side, each at its own cap', async () => {
    const live = new Map<string, number>(), peak = new Map<string, number>()
    await runCapped([...Array.from({ length: 4 }, () => job('pve1', live, peak)), ...Array.from({ length: 4 }, () => job('pve2', live, peak))], opts)
    expect(peak.get('pve1')).toBe(2)
    expect(peak.get('pve2')).toBe(2)
  })

  it('starts nothing any more once told so, ends what runs, and says which jobs did not run', async () => {
    const live = new Map<string, number>(), peak = new Map<string, number>()
    let left = 3
    const r = await runCapped(Array.from({ length: 6 }, () => job('pve1', live, peak)), { ...opts, mayStart: () => left-- > 0 })
    expect(r.map(x => x?.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', undefined, undefined, undefined])
  })

  it('retries a storage lock timeout, then succeeds', async () => {
    let calls = 0
    const live = new Map<string, number>(), peak = new Map<string, number>()
    const [r] = await runCapped([job('pve1', live, peak, async () => {
      calls++
      if (calls < 3) throw new Error("clone failed: can't lock file '/var/lock/pve-manager/pve-storage-R177-Thin' - got timeout")
      return 'cloned'
    })], opts)
    expect(r).toEqual({ status: 'fulfilled', value: 'cloned' })
    expect(calls).toBe(3)
  })

  it('does not retry a refusal such as a quota', async () => {
    let calls = 0
    const live = new Map<string, number>(), peak = new Map<string, number>()
    const [r] = await runCapped([job('pve1', live, peak, async () => { calls++; throw new Error('Quota exceeded') })], opts)
    expect(r?.status).toBe('rejected')
    expect(calls).toBe(1)
  })

  it('gives up after the last retry', async () => {
    let calls = 0
    const live = new Map<string, number>(), peak = new Map<string, number>()
    const [r] = await runCapped([job('pve1', live, peak, async () => { calls++; throw new Error('socket hang up') })], opts)
    expect(r?.status).toBe('rejected')
    expect(calls).toBe(4)
  })
})

describe('isRetryablePveError', () => {
  it.each([
    "can't lock file '/var/lock/pve-manager/pve-storage-R177-Thin' - got timeout",
    'read ECONNRESET',
    'SSL routines::unexpected eof while reading (UNEXPECTED_EOF)',
    'socket hang up',
  ])('retries %s', (msg) => expect(isRetryablePveError(new Error(msg))).toBe(true))

  it.each(['Quota exceeded', "VM 28610 already exists on node 'pve1'", 'unable to find configuration file for VM 28600'])('does not retry %s', (msg) => {
    expect(isRetryablePveError(new Error(msg))).toBe(false)
  })
})
