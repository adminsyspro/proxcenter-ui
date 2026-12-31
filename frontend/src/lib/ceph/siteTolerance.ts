import { haMemory, type HaMemory } from './siteHaMemory'
import { isChoose, resolveNum, ruleSegments, type CrushBucket, type CrushRule, type parseCrushMap } from './crushRules'
import { resolvePveNode } from './osdTable'
import type { CephCrushNode, CephInventory } from './types'

/*
   Can this cluster lose a site right now? Pure model of the answer, for a cluster spread over
   several sites (3 availability zones, or a stretch cluster with its tie-breaker): the sites of
   the CRUSH map, and for each of them what would be left of the pools, of the monitors and of the
   Corosync votes. The worst case counts, and a missing reading never gives a green verdict.
*/

/** CRUSH bucket types that stand for a site, widest first. */
export const SITE_TYPES = ['region', 'zone', 'datacenter', 'room'] as const

export type CrushMap = ReturnType<typeof parseCrushMap>

export interface Site {
  name: string
  hosts: string[]
  osdIds: number[]
  osdUp: number
  /** Every OSD of the site is down: its copies are gone, whether its nodes still run or not. */
  lost: boolean
  /** Its PVE nodes, those without OSD included, and how many are online. */
  nodes: number
  nodesUp: number
}

export interface SiteLayout {
  /** CRUSH type of the sites. */
  type: string
  stretch: boolean
  /** Name of the tie-breaker monitor of a stretch cluster. */
  tiebreaker: string | null
  sites: Site[]
}

export interface Check {
  state: 'ok' | 'fail' | 'unknown'
  /** The site whose loss breaks it. */
  site: string | null
  /** What stops, or what could not be read: pools, monitors or nodes. */
  names: string[]
}

export interface SiteVerdict {
  /** `noMemory`: the data survives, but the other sites lack the memory to start every HA guest again. */
  level: 'ok' | 'noMemory' | 'rebuilding' | 'notGuaranteed' | 'lost' | 'unknown'
  /** Sites without an OSD up, and those of them where no node runs either: these are down as a whole. */
  lostSites: string[]
  downSites: string[]
  pools: PoolsCheck
  mons: Check
  corosync: Check
  /** Null once a site is down as a whole: its guests have moved already. */
  ha: HaMemory | null
}

export interface PoolsCheck extends Check {
  /** Pools whose copies cannot be told to be in the sites: rule not understood, or OSDs outside every site. */
  unread: string[]
}

const OK: Check = { state: 'ok', site: null, names: [] }
export const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
const isSiteType = (type: string) => (SITE_TYPES as readonly string[]).includes(type)

/** CRUSH location of a monitor: `{datacenter=a}` in the monmap dump, an object in other releases. */
export function parseCrushLocation(v: unknown): Record<string, string> | null {
  const valid = locationPairs(v).filter((p): p is [string, string] => typeof p[0] === 'string' && typeof p[1] === 'string' && p[0] !== '' && p[1] !== '')

  return valid.length > 0 ? Object.fromEntries(valid) : null
}

/** The three shapes met: the text "{datacenter=a}", the list [{ key, val }] of Ceph 20, a plain object. */
function locationPairs(v: unknown): unknown[][] {
  if (typeof v === 'string') return v.replace(/^\{|\}$/g, '').split(',').map(p => p.split('=').map(s => s.trim()))
  if (Array.isArray(v)) return v.map((p: { key?: unknown; val?: unknown } | null) => [p?.key, p?.val])

  return v !== null && typeof v === 'object' ? Object.entries(v) : []
}

/** Whether the inventory is worth a site check: stretch mode, or two sites of one type that hold OSDs. Costs no read. */
export function isMultiSiteCandidate(inv: Pick<CephInventory, 'crushTree' | 'stretch'>): boolean {
  if (inv.stretch?.enabled) return true

  const found = new Map<string, Set<string>>()

  // One pass from the leaves up: tells whether the bucket holds an OSD, and records the sites that do on the way.
  const walk = (n: CephCrushNode): boolean => {
    const holds = (n.children ?? []).map(walk).includes(true) || n.type === 'osd'

    if (holds && isSiteType(n.type)) found.set(n.type, (found.get(n.type) ?? new Set()).add(n.name))

    return holds
  }

  for (const root of inv.crushTree ?? []) walk(root)

  return [...found.values()].some(names => names.size >= 2)
}

/** The bucket and everything below it. */
function below(crush: CrushMap, top: CrushBucket): CrushBucket[] {
  const byId = new Map(crush.buckets.map(b => [b.id, b]))
  const seen = new Set<number>()
  const out: CrushBucket[] = []
  const stack = [top]

  for (let b = stack.pop(); b; b = stack.pop()) {
    if (seen.has(b.id)) continue
    seen.add(b.id)
    out.push(b)
    stack.push(...b.children.map(id => byId.get(id)).filter((c): c is CrushBucket => c !== undefined))
  }

  return out
}

export const osdsOf = (crush: CrushMap, top: CrushBucket) => below(crush, top).filter(b => b.type === 'osd')

/** The buckets of a type that hold OSDs, in natural order. */
const bucketsOfType = (crush: CrushMap, type: string) =>
  crush.buckets.filter(b => b.type === type && osdsOf(crush, b).length > 0).sort((a, b) => natural(a.name, b.name))

/**
 * The most copies of a pool of `size` that the rule can put in one site; null when the rule cannot be read.
 * Several take ... emit blocks (the stretch rule of the Ceph documentation takes each site in turn) add up.
 */
export function copiesInSite(rule: Pick<CrushRule, 'steps'>, size: number, siteName: string, crush: CrushMap): number | null {
  const parts = ruleSegments(rule)
  const site = crush.buckets.find(b => b.name === siteName)

  if (!parts || !site) return null

  const rank = (type: string) => crush.types.indexOf(type)
  const inSite = below(crush, site)
  const inSiteIds = new Set(inSite.map(b => b.id))
  let left = size
  let copies = 0

  for (const { take, chooses } of parts) {
    const top = crush.buckets.find(b => b.name === take.item)

    if (!top) return null

    const emitted = Math.min(left, chooses.reduce((n, s) => n * Math.max(0, resolveNum(s.num, size)), 1))
    let here = 0

    if (inSiteIds.has(top.id)) here = emitted
    else if (below(crush, top).some(b => b.id === site.id)) {
      here = 1
      for (const s of chooses) {
        const type = s.type ?? 'osd'

        // A step at or above the site picks the branch of the site at most once.
        if (rank(type) >= rank(site.type)) continue

        const usable = inSite.filter(b => b.type === type && osdsOf(crush, b).some(o => !take.deviceClass || o.deviceClass === take.deviceClass))

        here *= Math.min(Math.max(0, resolveNum(s.num, size)), usable.length)
      }
      here = Math.min(here, emitted)
    }

    copies += here
    left -= emitted
  }

  return copies
}

/** Whether the rule spreads its copies over the buckets of that type. */
function spreadsOver(rule: CrushRule, type: string, names: Set<string>): boolean {
  if (rule.steps.some(s => isChoose(s) && s.type === type)) return true

  return new Set(rule.steps.filter(s => s.op === 'take' && names.has(s.item ?? '')).map(s => s.item)).size >= 2
}

function sitesOfType(inv: CephInventory, crush: CrushMap, type: string): Site[] {
  const up = new Set(inv.osds.list.filter(o => o.up).map(o => o.id))
  // Without the list of the OSDs no site can be told to be down.
  const known = !inv.unread?.includes('osds')

  const sites = bucketsOfType(crush, type).map(b => {
    const osdIds = osdsOf(crush, b).map(o => o.id).sort((x, y) => x - y)
    const osdUp = osdIds.filter(id => up.has(id)).length

    return { name: b.name, hosts: below(crush, b).filter(h => h.type === 'host').map(h => h.name).sort(natural), osdIds, osdUp, lost: known && osdUp === 0, nodes: 0, nodesUp: 0 }
  })
  const layout: SiteLayout = { type, stretch: false, tiebreaker: null, sites }

  for (const node of inv.pveNodes ?? []) {
    const site = sites.find(s => s.name === siteOfNode(node, inv, layout))

    if (!site) continue
    site.nodes++
    if (inv.pveNodeStatus?.[node] === 'online') site.nodesUp++
  }

  return sites
}

/** The sites to show, or null for a cluster that is not spread over sites (the page then stays as it is). */
export function siteLayout(inv: CephInventory, crush: CrushMap): SiteLayout | null {
  const stretch = inv.stretch?.enabled === true
  const rules = inv.pools.list.map(p => crush.rules.find(r => r.id === p.crushRule)).filter((r): r is CrushRule => r !== undefined)
  // A stretch cluster names its site type in the location of its monitors, whatever that type is.
  const located = stretch ? [...new Set(inv.monitors.list.flatMap(m => Object.keys(m.crushLocation ?? {})))].filter(k => k !== 'host' && k !== 'root') : []
  const types = [...SITE_TYPES.filter(k => !stretch || located.length === 0 || located.includes(k)), ...located.filter(k => !isSiteType(k))]

  for (const type of types) {
    const sites = sitesOfType(inv, crush, type)

    if (sites.length < 2) continue
    if (!stretch && !rules.some(r => spreadsOver(r, type, new Set(sites.map(x => x.name))))) continue

    return { type, stretch, tiebreaker: stretch ? (inv.stretch?.tiebreaker ?? null) : null, sites }
  }

  return null
}

/** The site of a host of the CRUSH map, matched like the OSD hosts (short name against FQDN). */
export function siteOfHost(host: string, layout: SiteLayout): string | null {
  const known = resolvePveNode(host, layout.sites.flatMap(s => s.hosts))

  return known === null ? null : (layout.sites.find(s => s.hosts.includes(known))?.name ?? null)
}

/** The site of a monitor: the location it was started with, else the one of its host. */
export function siteOfMon(mon: CephInventory['monitors']['list'][number], layout: SiteLayout): string | null {
  return mon.crushLocation?.[layout.type] ?? siteOfHost(mon.host, layout) ?? siteOfHost(mon.name, layout)
}

/** The site of a PVE node. One without OSD is in no site of the CRUSH map: the monitor it runs may say where it is. */
export function siteOfNode(name: string, inv: CephInventory, layout: SiteLayout): string | null {
  const mon = inv.monitors.list.find(m => resolvePveNode(m.host, [name]) === name)

  return siteOfHost(name, layout) ?? (mon ? siteOfMon(mon, layout) : null)
}

interface Voter {
  name: string
  site: string | null
  votes: number
  present: boolean
}

/** Whether a majority of the votes stays after the loss of any one site. A voter without a known site is counted both ways. */
function majorityCheck(voters: Voter[], total: number, sites: string[]): Check {
  const sum = (list: Voter[]) => list.reduce((n, v) => n + (v.present ? v.votes : 0), 0)
  let unsure: string | null = null

  for (const site of sites) {
    const known = sum(voters.filter(v => v.site !== null && v.site !== site))
    const floating = sum(voters.filter(v => v.site === null))

    if ((known + floating) * 2 <= total) return { state: 'fail', site, names: voters.filter(v => v.site === site).map(v => v.name) }
    if (known * 2 <= total) unsure ??= site
  }

  return unsure === null ? OK : { state: 'unknown', site: unsure, names: voters.filter(v => v.site === null).map(v => v.name) }
}

/** Corosync votes that can still go before the cluster loses its majority; null when they are not all known (a QDevice is not read). */
export function corosyncMargin({ corosync }: Pick<CephInventory, 'corosync'>): number | null {
  if (!corosync || corosync.qdevice || corosync.nodes.length === 0) return null

  const sum = (list: { votes: number }[]) => list.reduce((n, v) => n + v.votes, 0)

  return sum(corosync.nodes.filter(n => n.online)) - (Math.floor(sum(corosync.nodes) / 2) + 1)
}

/** The copies the rule can place at all: a site count too small for the pool leaves it short for good. */
function placeableCopies(rule: CrushRule, size: number, perSite: number[]): number {
  let left = size

  for (const { chooses } of ruleSegments(rule) ?? []) left -= Math.min(left, chooses.reduce((n, s) => n * Math.max(0, resolveNum(s.num, size)), 1))

  return Math.min(size - left, perSite.reduce((n, c) => n + c, 0))
}

/** The bucket at the top of the branch, null when the parents turn in a circle. */
function rootOf(crush: CrushMap, bucket: CrushBucket): CrushBucket | null {
  const seen = new Set([bucket.id])
  let root = bucket

  for (;;) {
    const parent = crush.buckets.find(b => b.children.includes(root.id))

    if (!parent) return root
    if (seen.has(parent.id)) return null
    seen.add(parent.id)
    root = parent
  }
}

/**
 * Whether the rule can put a copy where the sites do not tell the place: on OSDs outside every site, or in several
 * roots at once (the same building may be a site in each of them).
 */
function leavesSites(rule: CrushRule, crush: CrushMap, layout: SiteLayout): boolean {
  const siteBuckets = crush.buckets.filter(b => b.type === layout.type && layout.sites.some(s => s.name === b.name))
  const inSites = new Set(siteBuckets.flatMap(b => below(crush, b)).map(b => b.id))
  const roots = new Set<number>()

  for (const { take, chooses } of ruleSegments(rule) ?? []) {
    const top = crush.buckets.find(b => b.name === take.item)

    if (!top) return true

    const root = rootOf(crush, top)

    // Buckets that contain each other: such a map is not one of Ceph.
    if (!root) return true
    // A site that hangs under nothing is its own place.
    if (!inSites.has(root.id)) roots.add(root.id)
    if (inSites.has(top.id) || chooses.some(s => s.type === layout.type)) continue
    if (osdsOf(crush, top).some(o => !inSites.has(o.id) && (!take.deviceClass || o.deviceClass === take.deviceClass))) return true
  }

  return roots.size > 1
}

/** The sites whose loss would stop the pool; null when its copies cannot be told to be in the sites. */
function fatalSites(pool: CephInventory['pools']['list'][number], crush: CrushMap, layout: SiteLayout): string[] | null {
  const rule = crush.rules.find(r => r.id === pool.crushRule)
  const copies = rule ? layout.sites.map(s => copiesInSite(rule, pool.size, s.name, crush)) : []

  if (!rule || copies.includes(null) || leavesSites(rule, crush, layout)) return null

  const perSite = copies as number[]
  // In stretch mode Ceph lowers min_size by itself when a site goes: one copy left is enough.
  const need = layout.stretch ? 1 : pool.minSize
  const present = placeableCopies(rule, pool.size, perSite) - perSite.reduce((n, c, k) => n + (layout.sites[k].lost ? c : 0), 0)

  return layout.sites.filter((s, k) => !s.lost && present - perSite[k] < need).map(s => s.name)
}

function poolCheck(inv: CephInventory, crush: CrushMap, layout: SiteLayout): PoolsCheck {
  const failing = new Map<string, string[]>()
  const unread: string[] = []

  if (inv.unread?.length) return { state: 'unknown', site: null, names: [], unread }

  for (const pool of inv.pools.list) {
    const fatal = fatalSites(pool, crush, layout)

    if (!fatal) unread.push(pool.name)
    for (const site of fatal ?? []) failing.set(site, [...(failing.get(site) ?? []), pool.name])
  }

  const worst = [...failing.entries()].sort(([, a], [, b]) => b.length - a.length)[0]

  // Every pool that some loss would stop, and the site whose loss stops the most of them.
  if (worst) return { state: 'fail', site: worst[0], names: [...new Set([...failing.values()].flat())], unread }

  return unread.length > 0 ? { state: 'unknown', site: null, names: [], unread } : { ...OK, unread }
}

/** The three checks against the loss of one bucket of the type of the layout. */
function checksOf(inv: CephInventory, crush: CrushMap, layout: SiteLayout): Pick<SiteVerdict, 'pools' | 'mons' | 'corosync'> {
  const mons = inv.monitors.list
  const monSites = new Map(mons.map(m => [m, siteOfMon(m, layout)]))
  const sites = [...new Set([...layout.sites.map(s => s.name), ...[...monSites.values()].filter((s): s is string => s !== null)])]

  const monCheck: Check = mons.length === 0
    ? { state: 'unknown', site: null, names: [] }
    : majorityCheck(mons.map(m => ({ name: m.name, site: monSites.get(m) ?? null, votes: 1, present: m.inQuorum })), Math.max(inv.monitors.total, mons.length), sites)

  const votes = inv.corosync
  // The vote of a QDevice is not read, so nothing can be said with one.
  const corosync: Check = !votes || votes.qdevice || votes.nodes.length === 0
    ? { state: 'unknown', site: null, names: [] }
    : majorityCheck(votes.nodes.map(n => ({ name: n.name, site: siteOfNode(n.name, inv, layout), votes: n.votes, present: n.online })), votes.nodes.reduce((n, v) => n + v.votes, 0), sites)

  return { pools: poolCheck(inv, crush, layout), mons: monCheck, corosync }
}

/** The worse of two checks, the first one when they are equal. */
function worse<C extends Check>(a: C, b: C): C {
  const rank = { fail: 0, unknown: 1, ok: 2 }

  return rank[b.state] < rank[a.state] ? b : a
}

/** The verdict. `degraded`: what misses a copy, see degradedCount. */
export function siteTolerance(inv: CephInventory, degraded: number, crush: CrushMap, layout: SiteLayout): SiteVerdict {
  let checks = checksOf(inv, crush, layout)
  let widest = layout

  // Copies spread over rooms say nothing of the datacenter these rooms are in, which goes as a whole.
  if (layout.type === 'room' && !layout.stretch) {
    const datacenters = sitesOfType(inv, crush, 'datacenter')

    if (datacenters.length >= 2) {
      widest = { ...layout, type: 'datacenter', sites: datacenters }
      const wider = checksOf(inv, crush, widest)

      checks = { pools: worse(checks.pools, wider.pools), mons: worse(checks.mons, wider.mons), corosync: worse(checks.corosync, wider.corosync) }
    }
  }

  const states = new Set([checks.pools, checks.mons, checks.corosync].map(c => c.state))
  const lostSites = layout.sites.filter(s => s.lost).map(s => s.name)
  const downSites = layout.sites.filter(s => s.lost && s.nodesUp === 0).map(s => s.name)
  const ha = downSites.length > 0 ? null : haMemory(inv.ha, widest.sites.map(s => s.name), node => siteOfNode(node, inv, widest))
  let level: SiteVerdict['level'] = 'ok'

  if (lostSites.length > 0) level = 'lost'
  else if (states.has('fail')) level = 'notGuaranteed'
  else if (degraded > 0 || inv.stretch?.degraded || inv.stretch?.recovering) level = 'rebuilding'
  else if (states.has('unknown')) level = 'unknown'
  else if (ha?.state === 'fail') level = 'noMemory'

  return { level, lostSites, downSites, ...checks, ha }
}

/** A placement group that misses a copy, or that serves nothing (down, incomplete, peering...). */
function missesCopies(state: string): boolean {
  const tokens = new Set(state.split('+'))

  return !tokens.has('active') || tokens.has('undersized') || tokens.has('degraded')
}

interface LiveCopies {
  recovery: { degraded: number }
  pg: { byState: { state: string; count: number }[] }
}

/** What misses a copy: objects or placement groups of the Live read, else the placement groups of the inventory. */
export function degradedCount(inv: Pick<CephInventory, 'pgs'>, live: LiveCopies | null): number {
  const states = live ? live.pg.byState : (inv.pgs?.states ?? []).map(s => ({ state: s.state_name, count: s.count }))
  const groups = states.filter(s => missesCopies(s.state)).reduce((n, s) => n + s.count, 0)

  return Math.max(live?.recovery.degraded ?? 0, groups)
}
