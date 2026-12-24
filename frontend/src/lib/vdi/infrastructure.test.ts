/**
 * roadmap#285: the memory of the infrastructure's addresses behind the choice
 * of the address a portal dials.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const read = vi.hoisted(() => vi.fn<() => Promise<Set<string>>>())
vi.mock('@/lib/guestFileRestore/guestAddresses', () => ({ infrastructureAddresses: read }))

import { _resetInfrastructure, knownInfrastructureAddresses } from './infrastructure'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T10:00:00Z') })
  _resetInfrastructure()
  read.mockReset().mockResolvedValue(new Set(['10.42.0.101']))
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

describe('knownInfrastructureAddresses', () => {
  it('keeps the addresses 60 s, then reads them again', async () => {
    expect(await knownInfrastructureAddresses()).toEqual(new Set(['10.42.0.101']))
    read.mockResolvedValue(new Set(['10.42.0.102']))
    later(59_999)
    expect(await knownInfrastructureAddresses()).toEqual(new Set(['10.42.0.101']))
    expect(read).toHaveBeenCalledTimes(1)
    later(1)
    expect(await knownInfrastructureAddresses()).toEqual(new Set(['10.42.0.102']))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('shares one read between concurrent callers', async () => {
    const answers = await Promise.all([knownInfrastructureAddresses(), knownInfrastructureAddresses(), knownInfrastructureAddresses()])
    expect(read).toHaveBeenCalledTimes(1)
    for (const a of answers) expect(a).toEqual(new Set(['10.42.0.101']))
  })

  it('gives a failure to its callers and does not keep it', async () => {
    read.mockRejectedValueOnce(new Error('db down'))
    const answers = await Promise.allSettled([knownInfrastructureAddresses(), knownInfrastructureAddresses()])
    expect(answers.map(a => a.status)).toEqual(['rejected', 'rejected'])
    expect(read).toHaveBeenCalledTimes(1)
    expect(await knownInfrastructureAddresses()).toEqual(new Set(['10.42.0.101']))
  })

  it('never serves the old addresses in place of a failed read', async () => {
    await knownInfrastructureAddresses()
    later(60_000)
    read.mockRejectedValueOnce(new Error('db down'))
    await expect(knownInfrastructureAddresses()).rejects.toThrow('db down')
  })

  it('stops waiting when the signal of one caller fires, the read going on for the others', async () => {
    let answer!: (a: Set<string>) => void
    read.mockReturnValue(new Promise(resolve => { answer = resolve }))
    const ctl = new AbortController()
    const leaving = knownInfrastructureAddresses(ctl.signal)
    const staying = knownInfrastructureAddresses()
    ctl.abort(new Error('left'))
    await expect(leaving).rejects.toThrow('left')
    await expect(knownInfrastructureAddresses(ctl.signal)).rejects.toThrow('left')
    answer(new Set(['10.42.0.103']))
    expect(await staying).toEqual(new Set(['10.42.0.103']))
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('gives up on a read that never answers, so that the next caller starts another one', async () => {
    const limit = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(limit.signal)
    read.mockReturnValueOnce(new Promise(() => {}))
    const stuck = knownInfrastructureAddresses()
    limit.abort(new Error('too long'))
    await expect(stuck).rejects.toThrow('too long')
    expect(await knownInfrastructureAddresses()).toEqual(new Set(['10.42.0.101']))
  })
})
