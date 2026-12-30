/**
 * Measured CPU and memory power of a node, from the RAPL energy counters the
 * Linux kernel exposes under /sys/class/powercap (ui#1607).
 *
 * The Green IT figures are otherwise an estimate (TDP per core × CPU usage,
 * watts per GiB of RAM), which lands far above the real draw on a quiet
 * cluster. RAPL needs no BMC credentials and nothing installed on the node, so
 * it also works on hosted servers whose BMC is out of reach. It covers the CPU
 * packages and, where the platform reports it, the DRAM: not the disks, fans
 * or power supplies, which stay estimated.
 *
 * The counters are cumulative microjoules, so one read says nothing: the
 * command reads them twice, one second apart, and the power is the energy
 * spent over the time between the two reads. Time comes from /proc/uptime on
 * the node itself, read in the same grep as the counters, so the SSH round
 * trip never enters the division.
 *
 * energy_uj is readable by root only since the PLATYPUS fix (CVE-2020-8694):
 * each grep is marked asRoot, so a restricted account runs it through sudo
 * (sudoers rule ui-green-rapl). The directories themselves are world-readable,
 * so the globs expand under the account's own shell.
 *
 * Measured on the lab bare metal (Xeon Gold 6312U, PVE 9.2), one read:
 *
 *   /proc/uptime:1234567.89 9876543.21
 *   /sys/class/powercap/intel-rapl:0/name:package-0
 *   /sys/class/powercap/intel-rapl:0:0/name:dram
 *   /sys/class/powercap/intel-rapl:0/energy_uj:213152349226
 *   /sys/class/powercap/intel-rapl:0:0/energy_uj:53371607385
 *   /sys/class/powercap/intel-rapl:0/max_energy_range_uj:262143328850
 *   /sys/class/powercap/intel-rapl:0:0/max_energy_range_uj:65712999613
 *
 * AMD processors report through the same intel-rapl zones (package only, no
 * DRAM zone). A virtualized node has no powercap zone at all.
 */

import { asRoot } from '@/lib/ssh/sudo'

const ZONES = '/sys/class/powercap/intel-rapl:*'
const READ = `grep -H . /proc/uptime ${ZONES}/name ${ZONES}/energy_uj ${ZONES}/max_energy_range_uj 2>/dev/null`

/** Two reads one second apart, then `true`: grep exits 2 when a file is unreadable. */
export const RAPL_COMMAND = `${asRoot(READ)}; sleep 1; ${asRoot(READ)}; true`

type Zone = { name: string; energyUj: number; maxRangeUj: number }

export type RaplSample = {
  /** Seconds since boot, from /proc/uptime. */
  uptimeS: number
  /** By zone id ("intel-rapl:0", "intel-rapl:0:0"). */
  zones: Map<string, Partial<Zone>>
}

export type RaplPower = {
  /** Sum of the package zones. */
  packageW: number
  /** Sum of the DRAM zones, 0 when the platform has none. */
  dramW: number
  /** packageW + dramW: what replaces the CPU and RAM estimate of the node. */
  watts: number
}

const LINE = /^\/sys\/class\/powercap\/(intel-rapl(?::\d+)+)\/(name|energy_uj|max_energy_range_uj):(.+)$/
const UPTIME = /^\/proc\/uptime:(\d+(?:\.\d+)?)(?:\s|$)/

/** A node never draws more than this through one zone: anything above is a broken read. */
const MAX_PLAUSIBLE_ZONE_W = 2_000

/** Below this the time base is too short to divide by (10 ms resolution of /proc/uptime). */
const MIN_INTERVAL_S = 0.5

/** Splits the output into its reads, each one opened by its /proc/uptime line. */
export function parseRaplSamples(output: string): RaplSample[] {
  const samples: RaplSample[] = []

  for (const raw of output.split('\n')) {
    const line = raw.trim()
    const uptime = UPTIME.exec(line)

    if (uptime) {
      samples.push({ uptimeS: Number(uptime[1]), zones: new Map() })
      continue
    }

    const m = LINE.exec(line)
    const current = samples.at(-1)

    if (!m || !current) continue

    const [, id, key, value] = m
    const zone = current.zones.get(id) ?? {}

    if (key === 'name') zone.name = value.trim()
    else {
      const n = Number(value)

      if (!Number.isFinite(n) || n < 0) continue
      if (key === 'energy_uj') zone.energyUj = n
      else zone.maxRangeUj = n
    }

    current.zones.set(id, zone)
  }

  return samples
}

function kindOf(name: string | undefined): 'package' | 'dram' | null {
  if (!name) return null
  if (/^package-\d+$/.test(name)) return 'package'
  if (name === 'dram') return 'dram'

  // core, uncore: subzones of a package, already in its energy.
  return null
}

/** Energy spent between two counter values, across one wrap of the counter. */
function deltaUj(before: number, after: number, maxRangeUj: number | undefined): number | null {
  if (after >= before) return after - before
  if (!maxRangeUj || maxRangeUj <= before) return null

  return maxRangeUj - before + after
}

/**
 * The power between the first two reads, or null when the node gave nothing
 * usable: no powercap zone (a VM), counters it would not let the account
 * read, or a single read.
 */
export function computeRaplPower(samples: RaplSample[]): RaplPower | null {
  if (samples.length < 2) return null

  const [a, b] = samples
  const seconds = b.uptimeS - a.uptimeS

  if (seconds < MIN_INTERVAL_S) return null

  let packageW = 0
  let dramW = 0
  let measured = 0

  for (const [id, first] of a.zones) {
    const kind = kindOf(first.name ?? b.zones.get(id)?.name)
    const second = b.zones.get(id)

    if (!kind || first.energyUj === undefined || second?.energyUj === undefined) continue

    const uj = deltaUj(first.energyUj, second.energyUj, first.maxRangeUj ?? second.maxRangeUj)

    if (uj === null) continue

    const w = uj / 1e6 / seconds

    if (w > MAX_PLAUSIBLE_ZONE_W) continue
    if (kind === 'package') packageW += w
    else dramW += w
    measured++
  }

  if (measured === 0) return null

  return { packageW, dramW, watts: packageW + dramW }
}

/** Why a node has no measurement: no zone at all, or zones it would not let the account read. */
export function raplAbsenceReason(samples: RaplSample[]): 'no-rapl' | 'no-access' {
  const hasZone = samples.some(s => [...s.zones.values()].some(z => kindOf(z.name)))

  return hasZone ? 'no-access' : 'no-rapl'
}
