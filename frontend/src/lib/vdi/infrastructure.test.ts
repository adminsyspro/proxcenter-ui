/**
 * roadmap#285: the memory of the infrastructure's addresses behind the choice
 * of the address a portal dials.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const read = vi.hoisted(() => vi.fn<(tenantIds?: string[]) => Promise<Set<string>>>())
vi.mock('@/lib/guestFileRestore/guestAddresses', () => ({ infrastructureAddresses: read }))

import { _keptTenants, _resetInfrastructure, knownInfrastructureAddresses } from './infrastructure'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T10:00:00Z') })
  _resetInfrastructure()
  read.mockReset().mockResolvedValue(new Set(['10.42.0.101']))
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

describe('knownInfrastructureAddresses', () => {
  it('keeps the addresses 60 s, then reads them again', async () => {
    expect(await knownInfrastructureAddresses('default')).toEqual(new Set(['10.42.0.101']))
    read.mockResolvedValue(new Set(['10.42.0.102']))
    later(59_999)
    expect(await knownInfrastructureAddresses('default')).toEqual(new Set(['10.42.0.101']))
    expect(read).toHaveBeenCalledTimes(1)
    later(1)
    expect(await knownInfrastructureAddresses('default')).toEqual(new Set(['10.42.0.102']))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('shares one read between concurrent callers', async () => {
    const answers = await Promise.all([knownInfrastructureAddresses('default'), knownInfrastructureAddresses('default'), knownInfrastructureAddresses('default')])
    expect(read).toHaveBeenCalledTimes(1)
    for (const a of answers) expect(a).toEqual(new Set(['10.42.0.101']))
  })

  it('gives a failure to its callers and does not keep it', async () => {
    read.mockRejectedValueOnce(new Error('db down'))
    const answers = await Promise.allSettled([knownInfrastructureAddresses('default'), knownInfrastructureAddresses('default')])
    expect(answers.map(a => a.status)).toEqual(['rejected', 'rejected'])
    expect(read).toHaveBeenCalledTimes(1)
    expect(await knownInfrastructureAddresses('default')).toEqual(new Set(['10.42.0.101']))
  })

  it('never serves the old addresses in place of a failed read', async () => {
    await knownInfrastructureAddresses('default')
    later(60_000)
    read.mockRejectedValueOnce(new Error('db down'))
    await expect(knownInfrastructureAddresses('default')).rejects.toThrow('db down')
  })

  it('stops waiting when the signal of one caller fires, the read going on for the others', async () => {
    let answer!: (a: Set<string>) => void
    read.mockReturnValue(new Promise(resolve => { answer = resolve }))
    const ctl = new AbortController()
    const leaving = knownInfrastructureAddresses('default', ctl.signal)
    const staying = knownInfrastructureAddresses('default')
    ctl.abort(new Error('left'))
    await expect(leaving).rejects.toThrow('left')
    await expect(knownInfrastructureAddresses('default', ctl.signal)).rejects.toThrow('left')
    answer(new Set(['10.42.0.103']))
    expect(await staying).toEqual(new Set(['10.42.0.103']))
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('gives up on a read that never answers, so that the next caller starts another one', async () => {
    const limit = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(limit.signal)
    read.mockReturnValueOnce(new Promise(() => {}))
    const stuck = knownInfrastructureAddresses('default')
    limit.abort(new Error('too long'))
    await expect(stuck).rejects.toThrow('too long')
    expect(await knownInfrastructureAddresses('default')).toEqual(new Set(['10.42.0.101']))
  })

  describe('of each tenant', () => {
    it('reads the provider and the tenant, never another one, and remembers them apart', async () => {
      read.mockImplementation(async tenantIds => new Set(tenantIds))
      expect(await knownInfrastructureAddresses('t1')).toEqual(new Set(['default', 't1']))
      expect(await knownInfrastructureAddresses('t2')).toEqual(new Set(['default', 't2']))
      expect(await knownInfrastructureAddresses('default')).toEqual(new Set(['default']))
      expect(await knownInfrastructureAddresses('t1')).toEqual(new Set(['default', 't1']))
      expect(read.mock.calls).toEqual([[['default', 't1']], [['default', 't2']], [['default']]])
    })

    it('remembers a bounded number of tenants, the oldest forgotten first', async () => {
      for (let i = 0; i < 300; i++) await knownInfrastructureAddresses(`t${i}`)
      expect(_keptTenants()).toBe(256)
      read.mockClear()
      await knownInfrastructureAddresses('t299')
      expect(read).not.toHaveBeenCalled()
      await knownInfrastructureAddresses('t0')
      expect(read).toHaveBeenCalledTimes(1)
    })

    it('forgets the tenants whose addresses are too old', async () => {
      await knownInfrastructureAddresses('t1')
      later(60_000)
      await knownInfrastructureAddresses('t2')
      expect(_keptTenants()).toBe(1)
    })
  })
})
