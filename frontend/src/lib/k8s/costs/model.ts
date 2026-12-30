// OpenCost's allocation API (/allocation/compute) shares a cluster's cost
// among namespaces, workloads or nodes: what each one requested or used,
// times the configured prices. Pure: no client, no I/O.

export const COST_WINDOWS = ['24h', '7d', '30d'] as const
export type CostWindow = (typeof COST_WINDOWS)[number]
export const COST_AGGREGATES = ['namespace', 'controller', 'node'] as const
export type CostAggregate = (typeof COST_AGGREGATES)[number]

/** Names OpenCost gives to what belongs to no workload. */
export const IDLE = '__idle__'
export const UNMOUNTED = '__unmounted__'
export const UNALLOCATED = '__unallocated__'

export interface CostRow {
  name: string
  /** `idle` capacity paid for and reserved by nobody, `unmounted` volumes, `unallocated` without the aggregate's label. */
  special?: 'idle' | 'unmounted' | 'unallocated'
  /** The controller's kind (deployment, statefulset…) when aggregated by controller. */
  kind?: string
  namespace?: string
  cpuCost: number
  ramCost: number
  pvCost: number
  networkCost: number
  gpuCost: number
  totalCost: number
  /** Used over requested, 0 to 1 (above 1 when usage exceeds requests); absent when nothing was requested. */
  cpuEfficiency?: number
  ramEfficiency?: number
  totalEfficiency?: number
  cpuCoresAvg: number
  ramBytesAvg: number
}

export interface CostPricing {
  /**
   * `default`: OpenCost's built-in GCP us-central1 list prices, in US dollars;
   * `custom`: OpenCost's custom pricing; `proxcenter`: the cluster's prices set
   * in ProxCenter, applied to OpenCost's quantities.
   */
  source: 'default' | 'custom' | 'proxcenter'
  /** Set with ProxCenter's prices only: OpenCost knows no currency. */
  currency?: string
  /** Per vCPU hour, per GiB of RAM hour, per GiB of disk hour, as OpenCost holds them. */
  cpu?: number
  ram?: number
  storage?: number
  description?: string
}

export interface CostReport {
  window: CostWindow
  aggregate: CostAggregate
  start?: string
  end?: string
  rows: CostRow[]
  total: number
  pricing: CostPricing
}

type Obj = Record<string, any>
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

export function isCostWindow(v: unknown): v is CostWindow {
  return (COST_WINDOWS as readonly unknown[]).includes(v)
}
export function isCostAggregate(v: unknown): v is CostAggregate {
  return (COST_AGGREGATES as readonly unknown[]).includes(v)
}

const SPECIAL: Record<string, CostRow['special']> = { [IDLE]: 'idle', [UNMOUNTED]: 'unmounted', [UNALLOCATED]: 'unallocated' }

/** An efficiency OpenCost reports as 0 when nothing was requested is no measure: left out. */
function efficiency(v: unknown, requested: unknown): number | undefined {
  return num(requested) > 0 && Number.isFinite(v) ? Math.max(0, v as number) : undefined
}

/** Costs never go below zero: a window just begun can report tiny negative amounts. */
const money = (v: unknown): number => Math.max(0, Math.round(num(v) * 10_000) / 10_000)

/** ProxCenter's prices, and those OpenCost applied (to scale what it priced without quantities, idle capacity). */
export interface Reprice {
  ours: { cpu: number; ram: number; storage: number }
  theirs: { cpu: number; ram: number; storage: number }
}

const GIB = 2 ** 30

/** One resource's cost at our price: from the quantity when OpenCost gives one, else its cost scaled by the ratio of prices. */
function priced(quantity: unknown, theirCost: unknown, ours: number, theirs: number): number {
  if (num(quantity) > 0) return num(quantity) * ours
  return theirs > 0 ? num(theirCost) * (ours / theirs) : 0
}

function costsOf(a: Obj, reprice?: Reprice): { cpuCost: number; ramCost: number; pvCost: number } {
  if (!reprice) return { cpuCost: money(a?.cpuCost), ramCost: money(a?.ramCost), pvCost: money(a?.pvCost) }
  const { ours, theirs } = reprice
  return {
    cpuCost: money(priced(a?.cpuCoreHours, a?.cpuCost, ours.cpu, theirs.cpu)),
    ramCost: money(priced(num(a?.ramByteHours) / GIB, a?.ramCost, ours.ram, theirs.ram)),
    pvCost: money(priced(num(a?.pvByteHours) / GIB, a?.pvCost, ours.storage, theirs.storage)),
  }
}

export function rowOf(key: string, a: Obj, aggregate: CostAggregate, reprice?: Reprice): CostRow {
  const props = a?.properties ?? {}
  const own = costsOf(a, reprice)
  const networkCost = money(num(a?.networkCost) + num(a?.loadBalancerCost))
  const gpuCost = money(a?.gpuCost)
  const row: CostRow = {
    name: str(a?.name) ?? key,
    ...own,
    networkCost,
    gpuCost,
    totalCost: reprice ? money(own.cpuCost + own.ramCost + own.pvCost + networkCost + gpuCost) : money(a?.totalCost),
    cpuCoresAvg: Math.max(0, num(a?.cpuCoreUsageAverage)),
    ramBytesAvg: Math.max(0, num(a?.ramByteUsageAverage)),
  }
  const special = SPECIAL[key] ?? SPECIAL[row.name]
  if (special) row.special = special
  if (aggregate === 'controller') {
    // OpenCost names a controller `namespace/controller` only when asked; keep both readable.
    if (str(props.controllerKind)) row.kind = props.controllerKind
    if (str(props.namespace)) row.namespace = props.namespace
    if (str(props.controller)) row.name = props.controller
  }
  const cpuEff = efficiency(a?.cpuEfficiency, a?.cpuCoreRequestAverage)
  const ramEff = efficiency(a?.ramEfficiency, a?.ramByteRequestAverage)
  // The overall figure is weighted by cost: without cost it says nothing.
  const totalEff = (cpuEff !== undefined || ramEff !== undefined) && row.totalCost > 0 ? overallEfficiency(a, row, cpuEff, ramEff, !!reprice) : undefined
  if (cpuEff !== undefined) row.cpuEfficiency = cpuEff
  if (ramEff !== undefined) row.ramEfficiency = ramEff
  if (totalEff !== undefined) row.totalEfficiency = totalEff
  return row
}

/** OpenCost's figure, or with our prices the same cost-weighted mean of the CPU and RAM efficiencies. */
function overallEfficiency(a: Obj, row: CostRow, cpuEff: number | undefined, ramEff: number | undefined, repriced: boolean): number {
  if (!repriced) return Math.max(0, num(a?.totalEfficiency))
  const weight = row.cpuCost + row.ramCost
  return weight > 0 ? ((cpuEff ?? 0) * row.cpuCost + (ramEff ?? 0) * row.ramCost) / weight : 0
}

/** The accumulated allocation set as rows, costliest first, idle capacity last. */
export function reportOf(body: Obj, window: CostWindow, aggregate: CostAggregate, pricing: CostPricing, reprice?: Reprice): CostReport {
  const sets = Array.isArray(body?.data) ? body.data : []
  const set: Obj = sets.find((s: unknown) => s && typeof s === 'object') ?? {}
  const rows = Object.entries(set).map(([k, a]) => rowOf(k, a as Obj, aggregate, reprice))
  rows.sort((a, b) => Number(a.special === 'idle') - Number(b.special === 'idle') || b.totalCost - a.totalCost || a.name.localeCompare(b.name))
  const any = Object.values(set)[0] as Obj | undefined
  const report: CostReport = {
    window,
    aggregate,
    rows,
    total: money(rows.reduce((t, r) => t + r.totalCost, 0)),
    pricing,
  }
  if (str(any?.window?.start)) report.start = any!.window.start
  if (str(any?.window?.end)) report.end = any!.window.end
  return report
}

/** The prices of OpenCost's custom pricing ConfigMap, or the default ones when there is none. */
export function pricingOf(configMapData: Record<string, unknown> | null | undefined): CostPricing {
  if (!configMapData) return { source: 'default' }
  const rate = (k: string): number | undefined => {
    const n = Number(configMapData[k])
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  const out: CostPricing = { source: 'custom' }
  const cpu = rate('CPU')
  const ram = rate('RAM')
  const storage = rate('storage')
  const description = str(configMapData.description)
  if (cpu !== undefined) out.cpu = cpu
  if (ram !== undefined) out.ram = ram
  if (storage !== undefined) out.storage = storage
  if (description) out.description = description.slice(0, 200)
  return out
}

/** The ConfigMap OpenCost reads its custom prices from (the Helm chart's default name). */
export const CUSTOM_PRICING_CONFIGMAP = 'custom-pricing-model'
