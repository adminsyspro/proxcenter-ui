import { describe, expect, it } from 'vitest'

import { computeRaplPower, parseRaplSamples, RAPL_COMMAND, raplAbsenceReason } from './rapl'

const Z = '/sys/class/powercap'

/** One read as the node prints it: uptime, then the zones of the lab bare metal. */
function read(uptime: number, pkgUj: number, dramUj: number, opts: { maxPkg?: number; maxDram?: number } = {}): string {
  return [
    `/proc/uptime:${uptime.toFixed(2)} 394379767.70`,
    `${Z}/intel-rapl:0/name:package-0`,
    `${Z}/intel-rapl:0:0/name:dram`,
    `${Z}/intel-rapl:0/energy_uj:${pkgUj}`,
    `${Z}/intel-rapl:0:0/energy_uj:${dramUj}`,
    `${Z}/intel-rapl:0/max_energy_range_uj:${opts.maxPkg ?? 262143328850}`,
    `${Z}/intel-rapl:0:0/max_energy_range_uj:${opts.maxDram ?? 65712999613}`,
  ].join('\n')
}

describe('RAPL_COMMAND', () => {
  it('reads the counters twice, one second apart, each grep marked for sudo', () => {
    const parts = RAPL_COMMAND.split('; ')

    expect(parts).toHaveLength(4)
    expect(parts[1]).toBe('sleep 1')
    expect(parts[3]).toBe('true')
    expect(parts[0]).toBe(parts[2])
    expect(parts[0]).toContain('grep -H . /proc/uptime /sys/class/powercap/intel-rapl:*/name')
  })
})

describe('parseRaplSamples', () => {
  it('splits the output into one sample per uptime line', () => {
    const samples = parseRaplSamples(`${read(100, 1_000_000, 500_000)}\n${read(101, 2_000_000, 600_000)}\n`)

    expect(samples).toHaveLength(2)
    expect(samples[0].uptimeS).toBe(100)
    expect(samples[1].zones.get('intel-rapl:0')).toEqual({ name: 'package-0', energyUj: 2_000_000, maxRangeUj: 262143328850 })
    expect(samples[1].zones.get('intel-rapl:0:0')?.name).toBe('dram')
  })

  it('ignores lines before the first uptime, foreign paths and garbled values', () => {
    const samples = parseRaplSamples([
      `${Z}/intel-rapl:0/energy_uj:5`,
      '/proc/uptime:10.00 20.00',
      '/etc/shadow:root:x',
      `${Z}/intel-rapl:0/energy_uj:not-a-number`,
      `${Z}/intel-rapl:0/energy_uj:-3`,
      `${Z}/intel-rapl-mmio:0/energy_uj:7`,
    ].join('\n'))

    expect(samples).toHaveLength(1)
    expect(samples[0].zones.size).toBe(0)
  })

  it('returns nothing for an empty output', () => {
    expect(parseRaplSamples('')).toEqual([])
  })
})

describe('computeRaplPower', () => {
  it('divides the energy spent by the time between the reads', () => {
    // 130 J of package and 19 J of DRAM over exactly one second.
    const power = computeRaplPower(parseRaplSamples(`${read(100, 1_000_000_000, 10_000_000)}\n${read(101, 1_130_000_000, 29_000_000)}`))

    expect(power?.packageW).toBeCloseTo(130)
    expect(power?.dramW).toBeCloseTo(19)
    expect(power?.watts).toBeCloseTo(149)
  })

  it('uses the node time base, not one second', () => {
    const power = computeRaplPower(parseRaplSamples(`${read(100, 0, 0)}\n${read(102, 200_000_000, 0)}`))

    expect(power?.packageW).toBeCloseTo(100)
  })

  it('follows one wrap of the counter', () => {
    const max = 1_000_000_000
    const power = computeRaplPower(parseRaplSamples(`${read(100, max - 50_000_000, 0, { maxPkg: max })}\n${read(101, 50_000_000, 0, { maxPkg: max })}`))

    expect(power?.packageW).toBeCloseTo(100)
  })

  it('drops a zone that went backwards without a usable range', () => {
    const power = computeRaplPower(parseRaplSamples(`${read(100, 900, 0, { maxPkg: 0 })}\n${read(101, 100, 5_000_000, { maxPkg: 0 })}`))

    expect(power).toEqual({ packageW: 0, dramW: 5, watts: 5 })
  })

  it('discards an implausible reading', () => {
    const power = computeRaplPower(parseRaplSamples(`${read(100, 0, 0)}\n${read(101, 5_000_000_000, 10_000_000)}`))

    expect(power?.packageW).toBe(0)
    expect(power?.dramW).toBeCloseTo(10)
  })

  it('does not add the core and uncore subzones on top of their package', () => {
    const sub = (u: number, e: number) => [
      `/proc/uptime:${u}.00 1.00`,
      `${Z}/intel-rapl:0/name:package-0`,
      `${Z}/intel-rapl:0/energy_uj:${e}`,
      `${Z}/intel-rapl:0:0/name:core`,
      `${Z}/intel-rapl:0:0/energy_uj:${e}`,
      `${Z}/intel-rapl:0:1/name:uncore`,
      `${Z}/intel-rapl:0:1/energy_uj:${e}`,
    ].join('\n')

    expect(computeRaplPower(parseRaplSamples(`${sub(1, 0)}\n${sub(2, 40_000_000)}`))).toEqual({ packageW: 40, dramW: 0, watts: 40 })
  })

  it('sums the packages of a two-socket host', () => {
    const two = (u: number, e: number) => [
      `/proc/uptime:${u}.00 1.00`,
      `${Z}/intel-rapl:0/name:package-0`,
      `${Z}/intel-rapl:0/energy_uj:${e}`,
      `${Z}/intel-rapl:1/name:package-1`,
      `${Z}/intel-rapl:1/energy_uj:${e}`,
    ].join('\n')

    expect(computeRaplPower(parseRaplSamples(`${two(1, 0)}\n${two(2, 60_000_000)}`))?.packageW).toBeCloseTo(120)
  })

  it('needs two reads at least half a second apart', () => {
    expect(computeRaplPower(parseRaplSamples(read(100, 0, 0)))).toBeNull()
    expect(computeRaplPower(parseRaplSamples(`${read(100, 0, 0)}\n${read(100.2, 10, 10)}`))).toBeNull()
  })

  it('gives nothing for a node without any powercap zone', () => {
    expect(computeRaplPower(parseRaplSamples('/proc/uptime:1.00 1.00\n/proc/uptime:2.00 2.00'))).toBeNull()
  })
})

describe('raplAbsenceReason', () => {
  it('says no-rapl when the node has no zone at all (a VM)', () => {
    expect(raplAbsenceReason(parseRaplSamples('/proc/uptime:1.00 1.00\n/proc/uptime:2.00 2.00'))).toBe('no-rapl')
    expect(raplAbsenceReason([])).toBe('no-rapl')
  })

  it('says no-access when the zones are listed but their counters were not readable', () => {
    const names = (u: number) => `/proc/uptime:${u}.00 1.00\n${Z}/intel-rapl:0/name:package-0\n${Z}/intel-rapl:0/max_energy_range_uj:262143328850`

    expect(raplAbsenceReason(parseRaplSamples(`${names(1)}\n${names(2)}`))).toBe('no-access')
  })
})
