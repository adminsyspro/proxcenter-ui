import { describe, expect, it } from 'vitest'

import { fmtPct, fmtRate, fmtVolume, forecastStorage, summarizeVm, summarizeVms } from './myVmsInsights'
import type { RrdGuest, VmSeries } from './myVmsRrd'

const GIB = 1024 ** 3
const DAY = 86_400_000

const guest = (over: Partial<RrdGuest> = {}): RrdGuest =>
  ({ vmid: 100, name: 'web', type: 'qemu', node: 'pve1', connId: 'c1', status: 'running', maxcpu: 4, maxmem: 4 * GIB, diskBytes: 20 * GIB, ...over })

const series = (raw: any[], g: Partial<RrdGuest> = {}): VmSeries => ({ key: 'c1:qemu:100', name: 'web', raw, guest: guest(g) })

describe('summarizeVm', () => {
  it('has nothing to say about a guest without points', () => {
    expect(summarizeVm(series([]))).toBeNull()
    expect(summarizeVm({ key: 'k', name: 'n', raw: [{ cpu: 1 }] })).toBeNull()
  })

  it('averages and peaks CPU and RAM in % of what the guest is given', () => {
    const v = summarizeVm(series([
      { time: 60, cpu: 0.1, mem: GIB, maxmem: 4 * GIB },
      { time: 120, cpu: 0.3, mem: 2 * GIB, maxmem: 4 * GIB },
    ]))!

    expect(v.cpuAvg).toBeCloseTo(20)
    expect(v.cpuPeak).toBeCloseTo(30)
    expect(v.ramAvg).toBeCloseTo(37.5)
    expect(v.ramPeak).toBeCloseTo(50)
    expect(v.vcpus).toBe(4)
    expect(v.ramBytes).toBe(4 * GIB)
    expect(v.diskBytes).toBe(20 * GIB)
  })

  it('turns the network and disk rates into volumes over the step of the points', () => {
    const v = summarizeVm(series([
      { time: 0, netin: 100, netout: 10, diskread: 1000, diskwrite: 0 },
      { time: 1800, netin: 300, netout: 30, diskread: 0, diskwrite: 500 },
    ]))!

    expect(v.netIn).toBe(400 * 1800)
    expect(v.netOut).toBe(40 * 1800)
    expect(v.netPeak).toBe(330)
    expect(v.read).toBe(1000 * 1800)
    expect(v.write).toBe(500 * 1800)
    expect(v.ioPeak).toBe(1000)
  })

  it('flags the vCPU and the RAM a running guest leaves unused', () => {
    const idle = summarizeVm(series([{ time: 60, cpu: 0.1, mem: GIB, maxmem: 4 * GIB }]))!

    expect(idle.cpuOversized).toBe(true)
    expect(idle.ramOversized).toBe(true)

    const busy = summarizeVm(series([{ time: 60, cpu: 0.8, mem: 3.5 * GIB, maxmem: 4 * GIB }]))!

    expect(busy.cpuOversized).toBe(false)
    expect(busy.ramOversized).toBe(false)
  })

  it('gives nothing back below 2 vCPU or 1 GiB, nor for a stopped guest', () => {
    const small = summarizeVm(series([{ time: 60, cpu: 0.01, mem: 0.1 * GIB, maxmem: GIB }], { maxcpu: 1, maxmem: GIB }))!

    expect(small.cpuOversized).toBe(false)
    expect(small.ramOversized).toBe(false)

    const stopped = summarizeVm(series([{ time: 60, cpu: 0, mem: 0, maxmem: 4 * GIB }], { status: 'stopped' }))!

    expect(stopped.running).toBe(false)
    expect(stopped.cpuOversized).toBe(false)
    expect(stopped.ramOversized).toBe(false)
  })

  it('falls back on the sizes of the RRD when the inventory sent none', () => {
    const v = summarizeVm({ key: 'k', name: 'n', raw: [{ time: 60, cpu: 50, maxcpu: 2, maxmem: GIB, maxdisk: 8 * GIB }] })!

    expect(v.cpuPeak).toBe(50)
    expect(v.vcpus).toBe(2)
    expect(v.ramBytes).toBe(GIB)
    expect(v.diskBytes).toBe(8 * GIB)
    expect(v.running).toBe(true)
  })

  it('keeps only the guests with points', () => {
    expect(summarizeVms([series([{ time: 60, cpu: 0.1 }]), { key: 'x', name: 'x', raw: [] }]).map(v => v.name)).toEqual(['web'])
  })
})

describe('formats', () => {
  it('writes volumes, rates and shares', () => {
    expect(fmtVolume(0)).toBe('0 B')
    expect(fmtVolume(null)).toBe('0 B')
    expect(fmtVolume(512)).toBe('512 B')
    expect(fmtVolume(1.5 * 1024 ** 2)).toBe('1.5 MB')
    expect(fmtVolume(42 * GIB)).toBe('42 GB')
    expect(fmtRate(2048)).toBe('2.0 KB/s')
    expect(fmtPct(null)).toBe('–')
    expect(fmtPct(12.6)).toBe('13 %')
    expect(fmtPct(0.34)).toBe('0.3 %')
    expect(fmtPct(0)).toBe('0 %')
  })
})

describe('forecastStorage', () => {
  const now = 100 * DAY
  const line = (perDay: number, start: number, days = 10) =>
    Array.from({ length: days }, (_, i) => ({ t: now - (days - 1 - i) * DAY, mb: start + i * perDay }))

  it('has no date without a quota', () => {
    expect(forecastStorage(line(100, 1000), null, now)).toEqual({ kind: 'unlimited', currentMb: 1900 })
  })

  it('says when the quota is already reached', () => {
    expect(forecastStorage(line(100, 5000), 5000, now).kind).toBe('over')
  })

  it('waits for 3 points over 2 days', () => {
    expect(forecastStorage(line(100, 1000, 2), 10_000, now).kind).toBe('insufficient')
    expect(forecastStorage([{ t: now - 3600_000, mb: 1 }, { t: now - 1800_000, mb: 2 }, { t: now, mb: 3 }], 10_000, now).kind).toBe('insufficient')
  })

  it('extends the trend to the quota', () => {
    const f = forecastStorage(line(100, 1000), 4900, now)

    expect(f.kind).toBe('full')
    if (f.kind !== 'full') return
    expect(f.perDayMb).toBeCloseTo(100)
    expect(f.days).toBe(30)
    expect(f.at).toBeCloseTo(now + 30 * DAY, -3)
  })

  it('calls a flat, shrinking or very slow use stable', () => {
    expect(forecastStorage(line(0, 1000), 4900, now).kind).toBe('stable')
    expect(forecastStorage(line(-50, 3000), 4900, now).kind).toBe('stable')
    expect(forecastStorage(line(1, 1000), 100_000, now).kind).toBe('stable')
  })
})
