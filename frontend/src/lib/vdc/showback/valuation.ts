// Valuation of the vDC usage history (roadmap#286): the usage samples of a
// period turned into priced charges, one per vDC, charge period (hour or day)
// and resource. Pure, so the report, the exports and the tests share it.
//
// A sample holds until the next one of its vDC when the two are close enough
// for the sampler to have merely skipped a beat. Past that (the sampler was
// stopped) and after the last sample (the vDC was deleted), a sample holds one
// sampling step and nothing more is charged: a stop is never bridged. The step
// is the sampling interval written on the sample itself, so changing the
// interval never revalues the months already sampled (a row older than that
// column takes the current interval). What is charged is what the vDC holds:
// the vCPUs, RAM and disks allocated to its guests, running or not.
import { storageMap } from '@/lib/vdc/usageHistory/aggregate'

import type { ShowbackRateKey, ShowbackSettings } from './settings'

export const HOURS_PER_MONTH = 730
const HOUR_MS = 3_600_000
const MIB_PER_GIB = 1024

export type ShowbackGranularity = 'hour' | 'day'

export type ShowbackSample = {
  vdcId: string
  vdcName: string
  tenantId: string
  tenantName: string
  connectionId: string
  pvePoolName: string
  sampledAt: Date
  usedVcpus: number
  usedRamMb: number
  usedStorageMb: number
  usedVms: number
  usedStorageByStorage: unknown
  /** The sampling interval when the sample was taken, null on older rows. */
  intervalMinutes: number | null
}

export type ShowbackSku = 'vcpu' | 'ram' | 'storage' | 'vm'

export const SKU_RATE: Record<ShowbackSku, ShowbackRateKey> = {
  vcpu: 'vcpuHour',
  ram: 'ramGibHour',
  storage: 'storageGibMonth',
  vm: 'vmHour',
}

/** FOCUS PricingUnit of each resource (UnitFormat: `<singular>-<plural>`). */
export const SKU_UNIT: Record<ShowbackSku, string> = {
  vcpu: 'Core-Hours',
  ram: 'GiB-Hours',
  storage: 'GiB-Months',
  vm: 'VM-Hours',
}

export type ShowbackCharge = {
  periodStart: Date
  periodEnd: Date
  tenantId: string
  tenantName: string
  vdcId: string
  vdcName: string
  connectionId: string
  pvePoolName: string
  sku: ShowbackSku
  /** The storage of a disk line priced per storage, else null. */
  storageId: string | null
  /** In SKU_UNIT[sku]. */
  quantity: number
  /** The grid's price (FOCUS ListUnitPrice). */
  listUnitPrice: number
  /** The vDC's price when it has one, else the grid's (FOCUS ContractedUnitPrice). */
  contractedUnitPrice: number
  listCost: number
  /** What the vDC is charged: BilledCost, EffectiveCost and ContractedCost. */
  cost: number
}

export type ShowbackValuation = {
  charges: ShowbackCharge[]
  /** Resources used over the period without any price, so left out. */
  unpriced: ShowbackSku[]
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

/** Start of the UTC hour or day holding `t`. */
export function chargePeriodStart(t: number, granularity: ShowbackGranularity): number {
  const d = new Date(t)
  return granularity === 'hour'
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours())
    : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

function nextPeriod(start: number, granularity: ShowbackGranularity): number {
  if (granularity === 'hour') return start + HOUR_MS
  const d = new Date(start)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

/**
 * How far around a period samples are read: the one before it may still hold
 * at its start, three sampling steps of a day at most.
 */
export const SAMPLE_MARGIN_MS = 73 * HOUR_MS

/**
 * Until when each sample of one vDC (sorted by time) holds, given the
 * sampling step of each: the next sample when it is at most three steps away
 * (an hour at least, a skipped beat), else one step.
 */
export function holdEnds(samples: Array<{ at: number; stepMs: number }>): number[] {
  return samples.map((s, i) => {
    const next = samples[i + 1]
    return next && next.at - s.at <= Math.max(3 * s.stepMs, HOUR_MS) ? next.at : s.at + s.stepMs
  })
}

type Acc = { sample: ShowbackSample; periodStart: number; sku: ShowbackSku; storageId: string | null; quantity: number }

/**
 * The quantities of one sample over [start, end), in pricing units: a disk
 * on a storage with its own price is counted apart, the rest at the grid's
 * disk price.
 */
function sampleQuantities(s: ShowbackSample, hours: number, pricedStorages: Set<string>): Array<[ShowbackSku, string | null, number]> {
  const out: Array<[ShowbackSku, string | null, number]> = [
    ['vcpu', null, s.usedVcpus * hours],
    ['ram', null, (s.usedRamMb / MIB_PER_GIB) * hours],
    ['vm', null, s.usedVms * hours],
  ]
  let tieredMb = 0
  for (const [storageId, mb] of Object.entries(storageMap(s.usedStorageByStorage))) {
    if (!pricedStorages.has(storageId) || mb <= 0) continue
    tieredMb += mb
    out.push(['storage', storageId, (mb / MIB_PER_GIB) * hours / HOURS_PER_MONTH])
  }
  out.push(['storage', null, (Math.max(0, s.usedStorageMb - tieredMb) / MIB_PER_GIB) * hours / HOURS_PER_MONTH])
  return out
}

type ValuationOptions = { from: Date; to: Date; intervalMinutes: number; granularity: ShowbackGranularity; now?: Date }

/**
 * Values the samples one vDC at a time, so a caller can stream a large
 * history without holding it: `add` takes every sample of one vDC, `result`
 * prices what was accumulated.
 */
export function createValuator(settings: ShowbackSettings, opts: ValuationOptions) {
  const from = opts.from.getTime()
  const to = Math.min(opts.to.getTime(), (opts.now ?? new Date()).getTime())
  const fallbackMs = opts.intervalMinutes * 60_000
  const pricedStorages = new Set(settings.storageRates.map(r => r.storageId))
  const storagePrice = new Map(settings.storageRates.map(r => [r.storageId, r.gibMonth]))
  const vdcPrice = new Map(settings.vdcRates.map(r => [r.vdcId, r]))
  const acc = new Map<string, Acc>()

  /** Every sample of one vDC, in any order; the vDC keeps the names of its last sample. */
  function add(samples: ShowbackSample[]): void {
    if (samples.length === 0) return
    const sorted = [...samples].sort((a, b) => a.sampledAt.getTime() - b.sampledAt.getTime())
    const identity = sorted[sorted.length - 1]
    const ends = holdEnds(sorted.map(s => ({ at: s.sampledAt.getTime(), stepMs: s.intervalMinutes ? s.intervalMinutes * 60_000 : fallbackMs })))

    sorted.forEach((s, i) => {
      const start = Math.max(s.sampledAt.getTime(), from)
      const end = Math.min(ends[i], to)
      for (let p = chargePeriodStart(start, opts.granularity); p < end; p = nextPeriod(p, opts.granularity)) {
        const sliceStart = Math.max(start, p)
        const sliceEnd = Math.min(end, nextPeriod(p, opts.granularity))
        if (sliceEnd <= sliceStart) continue
        for (const [sku, storageId, quantity] of sampleQuantities(s, (sliceEnd - sliceStart) / HOUR_MS, pricedStorages)) {
          if (quantity <= 0) continue
          const key = `${s.vdcId}|${p}|${sku}|${storageId ?? ''}`
          const line = acc.get(key) ?? { sample: identity, periodStart: p, sku, storageId, quantity: 0 }
          line.quantity += quantity
          acc.set(key, line)
        }
      }
    })
  }

  /** The grid's price and the vDC's of one line, or null when neither prices it. */
  function pricesOf(line: Acc): { list: number; contracted: number } | null {
    const key = SKU_RATE[line.sku]
    const tier = line.storageId === null ? undefined : storagePrice.get(line.storageId)
    const grid = tier ?? settings.rates[key]
    const own = vdcPrice.get(line.sample.vdcId)?.[key] ?? null
    // A tiered disk keeps its storage price: a vDC price applies to the default disk line.
    const contracted = tier === undefined ? (own ?? grid) : grid
    if (contracted === null) return null
    return { list: grid ?? contracted, contracted }
  }

  function result(): ShowbackValuation {
    const charges: ShowbackCharge[] = []
    const unpriced = new Set<ShowbackSku>()
    for (const line of acc.values()) {
      const quantity = round6(line.quantity)
      if (quantity <= 0) continue
      const prices = pricesOf(line)
      if (!prices) {
        unpriced.add(line.sku)
        continue
      }
      const s = line.sample
      charges.push({
        periodStart: new Date(line.periodStart),
        periodEnd: new Date(nextPeriod(line.periodStart, opts.granularity)),
        tenantId: s.tenantId,
        tenantName: s.tenantName,
        vdcId: s.vdcId,
        vdcName: s.vdcName,
        connectionId: s.connectionId,
        pvePoolName: s.pvePoolName,
        sku: line.sku,
        storageId: line.storageId,
        quantity,
        listUnitPrice: prices.list,
        contractedUnitPrice: prices.contracted,
        listCost: round6(quantity * prices.list),
        cost: round6(quantity * prices.contracted),
      })
    }
    charges.sort((a, b) =>
      a.periodStart.getTime() - b.periodStart.getTime()
      || a.tenantName.localeCompare(b.tenantName)
      || a.vdcName.localeCompare(b.vdcName)
      || a.sku.localeCompare(b.sku)
      || (a.storageId ?? '').localeCompare(b.storageId ?? ''))
    return { charges, unpriced: [...unpriced].sort((a, b) => a.localeCompare(b)) }
  }

  return { add, result }
}

export function valueUsage(samples: ShowbackSample[], settings: ShowbackSettings, opts: ValuationOptions): ShowbackValuation {
  const byVdc = new Map<string, ShowbackSample[]>()
  for (const s of samples) {
    const list = byVdc.get(s.vdcId)
    if (list) list.push(s)
    else byVdc.set(s.vdcId, [s])
  }
  const valuator = createValuator(settings, opts)
  for (const list of byVdc.values()) valuator.add(list)
  return valuator.result()
}
