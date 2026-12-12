// ProxCenter's prices for a cluster's costs, entered directly or derived from
// what a server costs a month: the monthly cost is split between CPU and RAM
// by a share, then spread over the server's capacity and the hours of a
// month. Applied to the quantities OpenCost measures. Pure: no I/O.

export const HOURS_PER_MONTH = 730
export const CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'CAD', 'AUD', 'JPY', 'KRW', 'CNY'] as const
export type Currency = (typeof CURRENCIES)[number]
/** What cloud providers' prices come to, give or take: two thirds of a server's cost for its CPU. */
export const DEFAULT_CPU_SHARE = 0.67

/** OpenCost's built-in prices (its default.json, GCP us-central1), to scale what it priced without quantities. */
export const OPENCOST_DEFAULT_RATES = { cpu: 0.031611, ram: 0.004237, storage: 0.00005479452 } as const

export interface Rates {
  currency: Currency
  /** Per vCPU hour. */
  cpu: number
  /** Per GiB of RAM hour. */
  ram: number
  /** Per GiB of volume hour. */
  storage: number
}

/** The inputs of the from-a-server calculation, kept to reopen the dialog as it was. */
export interface ServerBasis {
  serverMonthly: number
  cpuShare: number
  vcpus: number
  ramGib: number
  storageMonthly?: number
  storageGib?: number
}

export interface SavedRates extends Rates {
  basis?: ServerBasis
  updatedBy?: string
  updatedAt?: string
}

const MAX_RATE = 1_000_000
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const nonNegative = (v: unknown, max = MAX_RATE): v is number => finite(v) && v >= 0 && v <= max
const positive = (v: unknown, max = MAX_RATE): v is number => finite(v) && v > 0 && v <= max

export function isCurrency(v: unknown): v is Currency {
  return (CURRENCIES as readonly unknown[]).includes(v)
}

/** The rates a server's monthly cost comes to; storage only when both its cost and capacity are given. */
export function ratesFromServer(b: ServerBasis): Omit<Rates, 'currency'> {
  const cpu = (b.serverMonthly * b.cpuShare) / b.vcpus / HOURS_PER_MONTH
  const ram = (b.serverMonthly * (1 - b.cpuShare)) / b.ramGib / HOURS_PER_MONTH
  const storage = b.storageMonthly && b.storageGib ? b.storageMonthly / b.storageGib / HOURS_PER_MONTH : 0
  return { cpu, ram, storage }
}

function parseBasis(raw: any): ServerBasis | null {
  if (!raw || typeof raw !== 'object') return null
  const { serverMonthly, cpuShare, vcpus, ramGib, storageMonthly, storageGib } = raw
  if (!positive(serverMonthly, 1e9) || !finite(cpuShare) || cpuShare < 0 || cpuShare > 1) return null
  if (!positive(vcpus, 1e6) || !positive(ramGib, 1e9)) return null
  const basis: ServerBasis = { serverMonthly, cpuShare, vcpus, ramGib }
  if (storageMonthly !== undefined && storageMonthly !== null) {
    if (!nonNegative(storageMonthly, 1e9)) return null
    basis.storageMonthly = storageMonthly
  }
  if (storageGib !== undefined && storageGib !== null) {
    if (!positive(storageGib, 1e12)) return null
    basis.storageGib = storageGib
  }
  return basis
}

/**
 * The rates to save from a request: `{ currency, basis }` derives them from a
 * server, `{ currency, cpu, ram, storage }` takes them as entered.
 */
export function parseRatesInput(body: any): { ok: true; rates: Rates; basis?: ServerBasis; error?: undefined } | { ok: false; error: string; rates?: undefined; basis?: undefined } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'invalid_body' }
  if (!isCurrency(body.currency)) return { ok: false, error: 'invalid_currency' }
  if (body.basis !== undefined && body.basis !== null) {
    const basis = parseBasis(body.basis)
    if (!basis) return { ok: false, error: 'invalid_basis' }
    return { ok: true, rates: { currency: body.currency, ...ratesFromServer(basis) }, basis }
  }
  if (!nonNegative(body.cpu) || !nonNegative(body.ram) || !nonNegative(body.storage)) return { ok: false, error: 'invalid_rates' }
  if (body.cpu === 0 && body.ram === 0) return { ok: false, error: 'invalid_rates' }
  return { ok: true, rates: { currency: body.currency, cpu: body.cpu, ram: body.ram, storage: body.storage } }
}

export interface HostCapacity {
  /** Proxmox hosts carrying the cluster's VMs, found in the inventory cache. */
  hosts: number
  /** Per host, averaged when they differ. */
  vcpus: number
  ramGib: number
}

/**
 * The capacity of the Proxmox hosts running the cluster's nodes, from the
 * inventory cache (no call to Proxmox): `members` are the cluster's VMs,
 * `inventories` the cached clusters with their nodes and guests.
 */
export function hostCapacity(members: { connectionId: string; vmid: number }[], inventories: any[]): HostCapacity | null {
  const hosts = new Map<string, { maxcpu: number; maxmem: number }>()
  for (const m of members) {
    const conn = inventories.find(c => c?.id === m.connectionId)
    const node = (Array.isArray(conn?.nodes) ? conn.nodes : []).find((n: any) =>
      (Array.isArray(n?.guests) ? n.guests : []).some((g: any) => Number(g?.vmid) === m.vmid))
    if (node && positive(node.maxcpu, 1e6) && positive(node.maxmem, 1e15)) hosts.set(`${m.connectionId}/${node.node}`, { maxcpu: node.maxcpu, maxmem: node.maxmem })
  }
  if (hosts.size === 0) return null
  const list = [...hosts.values()]
  return {
    hosts: list.length,
    vcpus: Math.round(list.reduce((t, h) => t + h.maxcpu, 0) / list.length),
    ramGib: Math.round(list.reduce((t, h) => t + h.maxmem, 0) / list.length / 2 ** 30),
  }
}
