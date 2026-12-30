import { describe, it, expect } from 'vitest'
import { hostCapacity, isCurrency, parseRatesInput, ratesFromServer } from './rates'

describe('ratesFromServer', () => {
  it('splits a server\'s monthly cost between CPU and RAM over its capacity and 730 hours', () => {
    const r = ratesFromServer({ serverMonthly: 400, cpuShare: 2 / 3, vcpus: 64, ramGib: 512 })
    expect(r.cpu).toBeCloseTo(400 * (2 / 3) / 64 / 730, 10)
    expect(r.ram).toBeCloseTo(400 * (1 / 3) / 512 / 730, 10)
    expect(r.storage).toBe(0)
    expect(ratesFromServer({ serverMonthly: 400, cpuShare: 0.5, vcpus: 1, ramGib: 1, storageMonthly: 73, storageGib: 100 }).storage).toBeCloseTo(0.001, 10)
  })
})

describe('parseRatesInput', () => {
  it('takes direct rates, or derives them from a server', () => {
    expect(parseRatesInput({ currency: 'EUR', cpu: 0.01, ram: 0.001, storage: 0 })).toEqual({ ok: true, rates: { currency: 'EUR', cpu: 0.01, ram: 0.001, storage: 0 } })
    const r = parseRatesInput({ currency: 'USD', basis: { serverMonthly: 730, cpuShare: 1, vcpus: 1, ramGib: 1, storageMonthly: null } })
    expect(r).toMatchObject({ ok: true, rates: { currency: 'USD', cpu: 1, ram: 0, storage: 0 }, basis: { serverMonthly: 730, cpuShare: 1, vcpus: 1, ramGib: 1 } })
  })
  it('refuses a bad currency, bad rates, all-zero rates and a bad server', () => {
    expect(parseRatesInput(null)).toEqual({ ok: false, error: 'invalid_body' })
    expect(parseRatesInput({ currency: 'XXX', cpu: 1, ram: 1, storage: 0 })).toEqual({ ok: false, error: 'invalid_currency' })
    expect(parseRatesInput({ currency: 'EUR', cpu: -1, ram: 1, storage: 0 })).toEqual({ ok: false, error: 'invalid_rates' })
    expect(parseRatesInput({ currency: 'EUR', cpu: 0, ram: 0, storage: 1 })).toEqual({ ok: false, error: 'invalid_rates' })
    expect(parseRatesInput({ currency: 'EUR', cpu: 'x', ram: 1, storage: 0 })).toEqual({ ok: false, error: 'invalid_rates' })
    for (const basis of [
      { serverMonthly: 0, cpuShare: 0.5, vcpus: 1, ramGib: 1 },
      { serverMonthly: 1, cpuShare: 1.5, vcpus: 1, ramGib: 1 },
      { serverMonthly: 1, cpuShare: 0.5, vcpus: 0, ramGib: 1 },
      { serverMonthly: 1, cpuShare: 0.5, vcpus: 1, ramGib: 1, storageMonthly: -1 },
      { serverMonthly: 1, cpuShare: 0.5, vcpus: 1, ramGib: 1, storageGib: 0 },
      'nope',
    ]) expect(parseRatesInput({ currency: 'EUR', basis })).toEqual({ ok: false, error: 'invalid_basis' })
    expect(isCurrency('CHF')).toBe(true)
  })
})

describe('hostCapacity', () => {
  const inventories = [
    { id: 'conn1', nodes: [
      { node: 'pve1', maxcpu: 8, maxmem: 32 * 2 ** 30, guests: [{ vmid: 101 }, { vmid: '102' }] },
      { node: 'pve2', maxcpu: 16, maxmem: 64 * 2 ** 30, guests: [{ vmid: 103 }] },
      { node: 'pve3', guests: [{ vmid: 104 }] },
    ] },
  ]
  it('averages the hosts running the cluster\'s VMs, each host once', () => {
    expect(hostCapacity([{ connectionId: 'conn1', vmid: 101 }, { connectionId: 'conn1', vmid: 102 }], inventories)).toEqual({ hosts: 1, vcpus: 8, ramGib: 32 })
    expect(hostCapacity([{ connectionId: 'conn1', vmid: 101 }, { connectionId: 'conn1', vmid: 103 }], inventories)).toEqual({ hosts: 2, vcpus: 12, ramGib: 48 })
  })
  it('knows nothing of a host without capacity, a VM not in the cache or an imported cluster', () => {
    expect(hostCapacity([{ connectionId: 'conn1', vmid: 104 }], inventories)).toBeNull()
    expect(hostCapacity([{ connectionId: 'other', vmid: 101 }], inventories)).toBeNull()
    expect(hostCapacity([], inventories)).toBeNull()
  })
})
