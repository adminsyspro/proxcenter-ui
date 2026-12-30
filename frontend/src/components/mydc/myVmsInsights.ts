import type { VmSeries } from './myVmsRrd'

/**
 * The figures of one guest over the chosen period, read from the RRD the
 * charts already load and the sizes the inventory already sent: no request
 * of its own.
 */
export interface VmInsight {
  key: string
  name: string
  running: boolean
  vcpus: number | null
  /** CPU and RAM in % of what the guest is given. */
  cpuAvg: number | null
  cpuPeak: number | null
  ramBytes: number | null
  ramAvg: number | null
  ramPeak: number | null
  /** Bytes over the period. */
  netIn: number
  netOut: number
  /** Bytes per second, the busiest point. */
  netPeak: number
  diskBytes: number | null
  read: number
  write: number
  ioPeak: number
  /** Running, and its peak leaves at least half of a vCPU or of the RAM unused. */
  cpuOversized: boolean
  ramOversized: boolean
}

/** A peak below these shares of what the guest is given leaves room to take back. */
export const CPU_OVERSIZED_PCT = 25
export const RAM_OVERSIZED_PCT = 50
const GIB = 1024 ** 3

const num = (v: unknown): number | null => {
  const n = Number(v)

  return v == null || v === '' || !Number.isFinite(n) ? null : n
}

/** Proxmox gives CPU as a 0..1 fraction; some sources already give %. */
const cpuPct = (v: unknown): number | null => {
  const n = num(v)

  return n == null ? null : Math.max(0, Math.min(100, n <= 1.5 ? n * 100 : n))
}

function ramPct(p: any): number | null {
  const mem = num(p?.mem ?? p?.memused)
  const max = num(p?.maxmem ?? p?.memtotal)

  if (mem == null) return null
  if (mem <= 1.5 && mem > 0) return Math.min(100, mem * 100)
  if (max && max > 0) return Math.max(0, Math.min(100, (mem / max) * 100))

  return null
}

/** The spacing of the points: an RRD timeframe keeps one step for all of them. */
function stepSeconds(times: number[]): number {
  const gaps: number[] = []

  for (let i = 1; i < times.length; i++) {
    const g = times[i] - times[i - 1]

    if (g > 0) gaps.push(g)
  }
  if (gaps.length === 0) return 60
  gaps.sort((a, b) => a - b)

  return gaps[Math.floor(gaps.length / 2)]
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)
const peak = (xs: number[]) => (xs.length ? Math.max(...xs) : null)

/** The figures of one guest, or null when it has no point in the period. */
export function summarizeVm(series: VmSeries): VmInsight | null {
  const points = (series.raw ?? []).filter(p => Number.isFinite(Number(p?.time)))

  if (points.length === 0) return null
  const times = points.map(p => Number(p.time)).sort((a, b) => a - b)
  const step = stepSeconds(times)
  const cpus: number[] = []
  const rams: number[] = []
  let netIn = 0
  let netOut = 0
  let netPeak = 0
  let read = 0
  let write = 0
  let ioPeak = 0

  for (const p of points) {
    const c = cpuPct(p?.cpu)
    const r = ramPct(p)

    if (c != null) cpus.push(c)
    if (r != null) rams.push(r)
    // RRD network and disk figures are rates averaged over the step.
    const i = num(p?.netin) ?? 0
    const o = num(p?.netout) ?? 0
    const rd = num(p?.diskread) ?? 0
    const wr = num(p?.diskwrite) ?? 0

    netIn += i * step
    netOut += o * step
    netPeak = Math.max(netPeak, i + o)
    read += rd * step
    write += wr * step
    ioPeak = Math.max(ioPeak, rd + wr)
  }

  const g = series.guest
  const last = points[points.length - 1]
  const vcpus = num(g?.maxcpu) ?? num(last?.maxcpu)
  const ramBytes = num(g?.maxmem) ?? num(last?.maxmem)
  const diskBytes = num(g?.diskBytes) ?? num(last?.maxdisk)
  const running = g?.status ? g.status === 'running' : true
  const cpuPeak = peak(cpus)
  const ramPeak = peak(rams)

  return {
    key: series.key,
    name: series.name,
    running,
    vcpus,
    cpuAvg: avg(cpus),
    cpuPeak,
    ramBytes,
    ramAvg: avg(rams),
    ramPeak,
    netIn,
    netOut,
    netPeak,
    diskBytes,
    read,
    write,
    ioPeak,
    cpuOversized: running && vcpus != null && vcpus > 1 && cpuPeak != null && cpuPeak < CPU_OVERSIZED_PCT,
    ramOversized: running && ramBytes != null && ramBytes > GIB && ramPeak != null && ramPeak < RAM_OVERSIZED_PCT,
  }
}

export const summarizeVms = (series: VmSeries[]): VmInsight[] =>
  series.map(summarizeVm).filter((v): v is VmInsight => v != null)

/** Bytes as the tables show them: 1.2 GB, 640 MB. */
export function fmtVolume(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let v = n
  let i = 0

  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }

  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`
}

export const fmtRate = (n: number | null | undefined): string => `${fmtVolume(n)}/s`

/** A share, with one decimal under 10 %: a quiet running guest reads 0.3 %, not 0 %. */
export const fmtPct = (n: number | null | undefined): string => {
  if (n == null) return '–'

  return n > 0 && n < 10 ? `${(Math.round(n * 10) / 10).toFixed(1)} %` : `${Math.round(n)} %`
}

// ---------------------------------------------------------------------------
// Storage forecast
// ---------------------------------------------------------------------------

export type StorageForecast =
  | { kind: 'unlimited'; currentMb: number }
  | { kind: 'insufficient'; currentMb: number }
  | { kind: 'over'; currentMb: number; quotaMb: number }
  | { kind: 'stable'; currentMb: number; quotaMb: number; perDayMb: number }
  | { kind: 'full'; currentMb: number; quotaMb: number; perDayMb: number; days: number; at: number }

const DAY_MS = 86_400_000
/** Under this, the trend says nothing: a few points, or less than two days. */
const MIN_POINTS = 3
const MIN_SPAN_MS = 2 * DAY_MS
/** Further than this, the date is a guess: say the use is stable. */
export const FORECAST_HORIZON_DAYS = 365

/**
 * When the storage quota will be full at the pace of the points: a least
 * squares line through them, extended to the quota.
 */
export function forecastStorage(points: Array<{ t: number; mb: number }>, quotaMb: number | null | undefined, now: number): StorageForecast {
  const sorted = points.filter(p => Number.isFinite(p.t) && Number.isFinite(p.mb)).sort((a, b) => a.t - b.t)
  const currentMb = sorted.length ? sorted[sorted.length - 1].mb : 0

  if (quotaMb == null || !(quotaMb > 0)) return { kind: 'unlimited', currentMb }
  if (currentMb >= quotaMb) return { kind: 'over', currentMb, quotaMb }
  if (sorted.length < MIN_POINTS || sorted[sorted.length - 1].t - sorted[0].t < MIN_SPAN_MS) {
    return { kind: 'insufficient', currentMb }
  }

  const n = sorted.length
  const mx = sorted.reduce((a, p) => a + p.t, 0) / n
  const my = sorted.reduce((a, p) => a + p.mb, 0) / n
  let sxy = 0
  let sxx = 0

  for (const p of sorted) {
    sxy += (p.t - mx) * (p.mb - my)
    sxx += (p.t - mx) ** 2
  }
  const perDayMb = sxx > 0 ? (sxy / sxx) * DAY_MS : 0

  if (perDayMb <= 0) return { kind: 'stable', currentMb, quotaMb, perDayMb }
  const days = (quotaMb - currentMb) / perDayMb

  if (days > FORECAST_HORIZON_DAYS) return { kind: 'stable', currentMb, quotaMb, perDayMb }

  return { kind: 'full', currentMb, quotaMb, perDayMb, days: Math.max(0, Math.ceil(days)), at: now + days * DAY_MS }
}
