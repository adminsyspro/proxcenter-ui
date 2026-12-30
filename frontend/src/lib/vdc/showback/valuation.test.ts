/**
 * vDC showback valuation (roadmap#286): usage samples turned into priced
 * charges, checked against quantities counted by hand.
 */
import { describe, expect, it } from 'vitest'

import { parseShowbackSettings, type ShowbackSettings } from './settings'
import { HOURS_PER_MONTH, holdEnds, valueUsage, type ShowbackSample } from './valuation'

const T = (iso: string) => new Date(iso)
const DAY = { from: T('2026-11-02T00:00:00Z'), to: T('2026-11-03T00:00:00Z') }
const NOW = T('2026-12-01T00:00:00Z')

function sample(at: string, over: Partial<ShowbackSample> = {}): ShowbackSample {
  return {
    vdcId: 'vdc-a', vdcName: 'Physics', tenantId: 't-uni', tenantName: 'University', connectionId: 'conn-1', pvePoolName: 'vdc-physics',
    sampledAt: T(at), usedVcpus: 4, usedRamMb: 8192, usedStorageMb: 102400, usedVms: 2, usedStorageByStorage: null, intervalMinutes: null,
    ...over,
  }
}

/** One sample every 15 minutes over the day, from 00:00 to 23:45. */
function fullDay(over: Partial<ShowbackSample> = {}): ShowbackSample[] {
  return Array.from({ length: 96 }, (_, i) => sample(new Date(DAY.from.getTime() + i * 15 * 60_000).toISOString(), over))
}

function settings(over: Partial<ShowbackSettings> = {}): ShowbackSettings {
  return { ...parseShowbackSettings({}), rates: { vcpuHour: 0.01, ramGibHour: 0.005, storageGibMonth: 0.1, vmHour: null }, ...over }
}

const opts = (over: Record<string, unknown> = {}) => ({ ...DAY, intervalMinutes: 15, granularity: 'day' as const, now: NOW, ...over })
const bySku = (charges: ReturnType<typeof valueUsage>['charges']) => Object.fromEntries(charges.map(c => [`${c.sku}${c.storageId ? `:${c.storageId}` : ''}`, c]))

describe('valueUsage', () => {
  it('values a full day of steady samples and reports the resources without a price', () => {
    const { charges, unpriced } = valueUsage(fullDay(), settings(), opts())
    const c = bySku(charges)

    expect(Object.keys(c).sort()).toEqual(['ram', 'storage', 'vcpu'])
    expect(c.vcpu).toMatchObject({ quantity: 96, cost: 0.96, listUnitPrice: 0.01, contractedUnitPrice: 0.01 })
    expect(c.ram).toMatchObject({ quantity: 192, cost: 0.96 })
    // 100 GiB for 24 of the 730 hours of a month.
    expect(c.storage.quantity).toBeCloseTo((100 * 24) / HOURS_PER_MONTH, 6)
    expect(c.storage.cost).toBeCloseTo(0.328767, 6)
    expect(c.vcpu.periodStart.toISOString()).toBe('2026-11-02T00:00:00.000Z')
    expect(c.vcpu.periodEnd.toISOString()).toBe('2026-11-03T00:00:00.000Z')
    expect(unpriced).toEqual(['vm'])
  })

  it('charges nothing while the sampler was stopped: a gap in the sampling is not invented', () => {
    const at = ['00:00', '00:15', '00:30', '03:00', '03:15'].map(h => sample(`2026-11-02T${h}:00Z`))
    const { charges } = valueUsage(at, settings(), opts())

    // 00:00 to 00:45 (the last sample before the gap holds one step), then 03:00 to 03:30.
    expect(bySku(charges).vcpu.quantity).toBe(4 * 1.25)
  })

  it('bridges a skipped sample', () => {
    const at = ['00:00', '00:15', '00:45', '01:00'].map(h => sample(`2026-11-02T${h}:00Z`))
    const { charges } = valueUsage(at, settings(), opts())

    expect(bySku(charges).vcpu.quantity).toBe(4 * 1.25)
  })

  it('starts the day with the sample taken just before it, and stops a deleted vDC one step after its last one', () => {
    // 23:30 the day before holds until 00:15; the vDC is deleted after 00:15.
    const { charges } = valueUsage([sample('2026-11-01T23:30:00Z'), sample('2026-11-02T00:15:00Z')], settings(), opts())

    // 00:00 to 00:15 from the first sample, 00:15 to 00:30 from the last one.
    expect(bySku(charges).vcpu.quantity).toBe(2)
  })

  it('counts a resize from the sample that measured it', () => {
    const samples = [sample('2026-11-02T00:00:00Z'), sample('2026-11-02T00:30:00Z', { usedVcpus: 8 }), sample('2026-11-02T01:00:00Z', { usedVcpus: 8 })]
    const { charges } = valueUsage(samples, settings(), opts())

    // 30 min at 4, then 30 min at 8, then the last sample holds its 15 min step at 8.
    expect(bySku(charges).vcpu.quantity).toBe(2 + 4 + 2)
  })

  it('splits a sample across the hours it spans', () => {
    const { charges } = valueUsage([sample('2026-11-02T10:30:00Z'), sample('2026-11-02T11:30:00Z')], settings(), opts({ granularity: 'hour' }))
    const vcpu = charges.filter(c => c.sku === 'vcpu')

    expect(vcpu.map(c => [c.periodStart.toISOString(), c.quantity])).toEqual([
      ['2026-11-02T10:00:00.000Z', 2],
      ['2026-11-02T11:00:00.000Z', 3],
    ])
  })

  it('never charges the future', () => {
    const at = [sample('2026-11-02T10:00:00Z'), sample('2026-11-02T10:15:00Z')]
    const { charges } = valueUsage(at, settings(), opts({ now: T('2026-11-02T10:20:00Z') }))

    // 15 minutes, then 5 of the 15 the last sample would hold.
    expect(bySku(charges).vcpu.quantity).toBe(1.333333)
  })

  it('values a past month the same whatever the sampling interval is set to today', () => {
    // Sampled every 2 hours at the time, which each sample recorded.
    const at = Array.from({ length: 12 }, (_, i) => sample(new Date(DAY.from.getTime() + i * 7_200_000).toISOString(), { intervalMinutes: 120 }))

    for (const intervalMinutes of [1, 15, 120, 1440]) {
      expect(bySku(valueUsage(at, settings(), opts({ intervalMinutes })).charges).vcpu.quantity).toBe(96)
    }
  })

  it('stops a vDC sampled daily one day after its last sample, not three', () => {
    const at = [sample('2026-11-02T00:00:00Z', { intervalMinutes: 1440 })]
    const month = opts({ to: T('2026-11-10T00:00:00Z') })

    expect(valueUsage(at, settings(), month).charges.filter(c => c.sku === 'vcpu').map(c => c.quantity)).toEqual([96])
  })

  it('prices a disk on a storage with its own price apart, the rest at the grid price', () => {
    const samples = fullDay({ usedStorageByStorage: { fast: 20480, slow: 10240 } })
    const { charges } = valueUsage(samples, settings({ storageRates: [{ storageId: 'fast', gibMonth: 0.5 }] }), opts())
    const c = bySku(charges)

    expect(c['storage:fast'].quantity).toBeCloseTo((20 * 24) / HOURS_PER_MONTH, 6)
    expect(c['storage:fast'].contractedUnitPrice).toBe(0.5)
    // 100 GiB in all, 20 of them on fast: 80 at the grid price (slow has no price of its own).
    expect(c.storage.quantity).toBeCloseTo((80 * 24) / HOURS_PER_MONTH, 6)
  })

  it('charges a vDC its own price, the grid price staying the list price', () => {
    const own = { vdcId: 'vdc-a', vcpuHour: 0.02, ramGibHour: null, storageGibMonth: null, vmHour: 0.1 }
    const { charges, unpriced } = valueUsage(fullDay(), settings({ vdcRates: [own] }), opts())
    const c = bySku(charges)

    expect(c.vcpu).toMatchObject({ listUnitPrice: 0.01, contractedUnitPrice: 0.02, listCost: 0.96, cost: 1.92 })
    expect(c.ram).toMatchObject({ listUnitPrice: 0.005, contractedUnitPrice: 0.005 })
    // No grid price for guests: the vDC price is both.
    expect(c.vm).toMatchObject({ quantity: 48, listUnitPrice: 0.1, contractedUnitPrice: 0.1, cost: 4.8 })
    expect(unpriced).toEqual([])
  })

  it('keeps vDCs apart and names each after its last sample', () => {
    const other = { vdcId: 'vdc-b', vdcName: 'Chemistry', pvePoolName: 'vdc-chem' }
    const samples = [
      sample('2026-11-02T00:00:00Z', other),
      sample('2026-11-02T00:00:00Z'),
      sample('2026-11-02T00:30:00Z', { vdcName: 'Physics Lab' }),
    ]
    const { charges } = valueUsage(samples, settings(), opts())
    const vcpu = charges.filter(c => c.sku === 'vcpu')

    // A lone sample holds one sampling step, and so does the last of two.
    expect(vcpu.map(c => [c.vdcName, c.quantity])).toEqual([['Chemistry', 1], ['Physics Lab', 3]])
  })

  it('leaves out what no price covers and empty quantities', () => {
    const none = parseShowbackSettings({})
    expect(valueUsage(fullDay(), none, opts())).toEqual({ charges: [], unpriced: ['ram', 'storage', 'vcpu', 'vm'] })
    expect(valueUsage(fullDay({ usedVcpus: 0, usedRamMb: 0, usedStorageMb: 0, usedVms: 0 }), none, opts())).toEqual({ charges: [], unpriced: [] })
  })
})

describe('holdEnds', () => {
  const MIN = 60_000
  const ends = (minutes: number[], step = 15) => holdEnds(minutes.map(m => ({ at: m * MIN, stepMs: step * MIN }))).map(t => t / MIN)

  it('bridges a skipped beat, and holds one step before a stop and after the last sample', () => {
    // A gap of 30 (one beat skipped) and of 60 (the least bridged) hold; 61 does not.
    expect(ends([0, 15, 45, 105, 166])).toEqual([15, 45, 105, 120, 181])
    // Sampled daily: three days are a skipped beat or two, four are a stop.
    expect(ends([0, 4320, 10081], 1440)).toEqual([4320, 5760, 11521])
  })

  it('never bridges stops, whatever their lengths around a sample', () => {
    // The end of a run every 15 minutes, then samples 161, 248 and 1784 minutes apart.
    expect(ends([0, 15, 30, 191, 439, 2223])).toEqual([15, 30, 45, 206, 454, 2238])
  })

  it('takes the step of each sample: a change of interval loses nothing', () => {
    const at = [[0, 15], [15, 15], [30, 120], [150, 120], [270, 120]].map(([m, step]) => ({ at: m * MIN, stepMs: step * MIN }))

    expect(holdEnds(at).map(t => t / MIN)).toEqual([15, 30, 150, 270, 390])
  })
})

describe('parseShowbackSettings', () => {
  it('falls back to the defaults on a corrupt row, never throws', () => {
    expect(parseShowbackSettings({ currency: 'euros' })).toMatchObject({ currency: 'EUR', providerName: 'ProxCenter', rates: { vcpuHour: null } })
    expect(parseShowbackSettings(null).vdcRates).toEqual([])
  })
})
