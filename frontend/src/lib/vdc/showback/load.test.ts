/**
 * Showback loading (roadmap#286): the period asked for, and the valuation of
 * a real history table with the stored grid.
 */
import { beforeEach, describe, expect, it } from 'vitest'

import { prismaTest, truncate } from '../../../__tests__/setup/prisma-test'

import { loadShowback, parseGranularity, parseShowbackPeriod } from './load'
import { loadShowbackSettings, parseShowbackSettings, saveShowbackSettings } from './settings'

const q = (s: string) => new URLSearchParams(s)
const NOW = new Date('2026-12-06T10:00:00Z')

describe('parseShowbackPeriod', () => {
  it('reads a month, a day, or the current month', () => {
    expect(parseShowbackPeriod(q('month=2026-11'), NOW)).toEqual({ from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z'), label: '2026-11' })
    expect(parseShowbackPeriod(q('date=2026-12-05'), NOW)).toEqual({ from: new Date('2026-12-05T00:00:00Z'), to: new Date('2026-12-06T00:00:00Z'), label: '2026-12-05' })
    expect(parseShowbackPeriod(q(''), NOW)).toMatchObject({ label: '2026-12', from: new Date('2026-12-01T00:00:00Z') })
  })

  it('refuses a malformed or impossible period, and both at once', () => {
    expect(parseShowbackPeriod(q('month=2026-13'), NOW)).toEqual({ error: 'month must be YYYY-MM' })
    expect(parseShowbackPeriod(q('date=2026-02-30'), NOW)).toEqual({ error: 'date must be YYYY-MM-DD' })
    expect(parseShowbackPeriod(q('date=yesterday'), NOW)).toEqual({ error: 'date must be YYYY-MM-DD' })
    expect(parseShowbackPeriod(q('month=2026-11&date=2026-11-02'), NOW)).toEqual({ error: 'Give month or date, not both' })
  })

  it('reads the granularity, day by default', () => {
    expect(parseGranularity(null)).toBe('day')
    expect(parseGranularity('hour')).toBe('hour')
    expect(parseGranularity('week')).toBeNull()
  })
})

describe('loadShowback', () => {
  beforeEach(async () => {
    await truncate(['vdc_usage_history', 'settings'])
    const base = { vdcName: 'Physics', tenantId: 't-uni', tenantName: 'University', pvePoolName: 'vdc-physics', usedVcpus: 4, usedRamMb: 0, usedStorageMb: 0, usedVms: 1, intervalMinutes: 60 }
    await prismaTest.vdcUsageSample.createMany({
      data: [
        // 30 minutes before the day: still holds for its first half hour.
        { id: 's0', vdcId: 'vdc-a', connectionId: 'conn-1', sampledAt: new Date('2026-12-04T23:30:00Z'), ...base },
        { id: 's1', vdcId: 'vdc-a', connectionId: 'conn-1', sampledAt: new Date('2026-12-05T00:30:00Z'), ...base },
        { id: 's2', vdcId: 'vdc-b', connectionId: 'conn-2', sampledAt: new Date('2026-12-05T00:00:00Z'), ...base, vdcName: 'Ops' },
        // The next day: not in the period, and too far for s1 to hold until it.
        { id: 's3', vdcId: 'vdc-a', connectionId: 'conn-1', sampledAt: new Date('2026-12-06T00:00:00Z'), ...base },
      ],
    })
    await saveShowbackSettings({ ...parseShowbackSettings({}), currency: 'CAD', rates: { vcpuHour: 0.5, ramGibHour: null, storageGibMonth: null, vmHour: null } })
  })

  it('values the samples covering the period with the stored grid', async () => {
    const period = parseShowbackPeriod(q('date=2026-12-05'), NOW)
    if ('error' in period) throw new Error(period.error)
    const { valuation, settings } = await loadShowback(period, 'day')

    expect(settings.currency).toBe('CAD')
    // Sampled hourly. vdc-a: 00:00 to 00:30 from s0, then s1 holds its hour: 1.5 h x 4 vCPU.
    // vdc-b: a lone sample holds its hour.
    expect(valuation.charges.map(c => [c.vdcName, c.sku, c.quantity, c.cost])).toEqual([
      ['Ops', 'vcpu', 4, 2],
      ['Physics', 'vcpu', 6, 3],
    ])
    expect(valuation.unpriced).toEqual(['vm'])
  })

  it('values only the connections the caller may see', async () => {
    const period = parseShowbackPeriod(q('date=2026-12-05'), NOW)
    if ('error' in period) throw new Error(period.error)
    const { valuation } = await loadShowback(period, 'day', ['conn-1'])

    expect(valuation.charges.map(c => c.vdcName)).toEqual(['Physics'])
  })

  it('reads the history by pages without changing the result', async () => {
    const period = parseShowbackPeriod(q('date=2026-12-05'), NOW)
    if ('error' in period) throw new Error(period.error)
    const whole = await loadShowback(period, 'day')
    // Pages of one and of two rows: a vDC split across pages is still valued as one.
    for (const pageSize of [1, 2]) {
      expect((await loadShowback(period, 'day', null, pageSize)).valuation).toEqual(whole.valuation)
    }
  })

  it('keeps one price per storage and per vDC when saved twice', async () => {
    await saveShowbackSettings({
      ...parseShowbackSettings({}),
      storageRates: [{ storageId: 'fast', gibMonth: 1 }, { storageId: 'fast', gibMonth: 2 }],
      vdcRates: [{ vdcId: 'vdc-a', vcpuHour: 1, ramGibHour: null, storageGibMonth: null, vmHour: null }, { vdcId: 'vdc-a', vcpuHour: 3, ramGibHour: null, storageGibMonth: null, vmHour: null }],
    })
    const stored = await loadShowbackSettings()

    expect(stored.storageRates).toEqual([{ storageId: 'fast', gibMonth: 2 }])
    expect(stored.vdcRates.map(r => r.vcpuHour)).toEqual([3])
  })
})
