import { ruleSegments, type CrushRule } from './crushRules'
import { resolvePveNode } from './osdTable'
import { copiesInSite, natural, osdsOf, SITE_TYPES, type CrushMap } from './siteTolerance'
import type { CephInventory } from './types'

/*
   Would Ceph accept stretch mode on this cluster, and what is missing? Pure model: the site the
   administrator gives to each node on one side, the inventory, the CRUSH map and one reading made
   on demand (default pool size, latency) on the other. Nothing is written anywhere.

   "Required" holds what Ceph itself refuses (OSDMonitor::try_enable_stretch_mode_pools and
   try_enable_stretch_mode, MonmapMonitor::try_enable_stretch_mode, v20.2.0), "before" what Ceph would
   accept at the risk of the data, "recommended" what the Proxmox VE guide "Stretch Cluster" asks for,
   and the steps are what is left to do by hand. What could not be read is "unknown", never a success.
*/

export type SiteChoice = 'a' | 'b' | 'tie'
/** The place of each node; null or absent: not chosen. */
export type SiteChoices = Record<string, SiteChoice | null>

export interface LatencyPair {
  from: string
  to: string
  /** Null when nothing came back. */
  avgMs: number | null
  maxMs: number | null
  lossPct: number
}

export interface LatencyReading {
  pairs: LatencyPair[]
  error: 'ssh-disabled' | 'ssh-host-key' | 'ssh-failed' | 'no-address' | 'unread' | null
}

/** What could bring guests to the tie-breaker; null: not read. */
export interface TieReading {
  node: string
  /** The guests on it now. */
  guests: string[] | null
  /** The HA resources that may be started there. */
  resources: string[] | null
  /** The storages that can hold a guest there. */
  storages: string[] | null
}

/** What GET /ceph/stretch-readiness reads, on demand. */
export interface StretchReading {
  /** osd_pool_default_size and osd_pool_default_min_size as Ceph applies them; null when they could not be read. */
  defaults: { size: number; minSize: number } | null
  latency: LatencyReading
  /** From the tie-breaker to nodes of both sites, and what could run on it; null when none was chosen. */
  tieLatency: LatencyReading | null
  tie: TieReading | null
  /** Corosync links every node has; null when they could not be read. */
  links: number | null
}

export type RequiredId = 'mons' | 'crushSites' | 'weight' | 'replicated' | 'poolSize'
export type BeforeId = 'pgs' | 'health' | 'hosts'
export type RecommendedId = 'latency' | 'tieLatency' | 'links' | 'nodes' | 'monsPerSite' | 'osdsOutside' | 'flash' | 'ruleClass' | 'managers' | 'tieGuests' | 'room' | 'rebuild'
export type StepId = 'crushSites' | 'rule' | 'monLocations' | 'election'
type Values = Record<string, string | number | string[]>

export interface ReadinessItem<Id extends string = string> {
  id: Id
  /** "warn": what blocks is met, what is advised is not. */
  state: 'ok' | 'warn' | 'fail' | 'unknown'
  /** Which sentence tells it, and what goes in it. */
  text: string
  values: Values
}

export interface Readiness {
  level: 'ready' | 'warnings' | 'unknown' | 'notReady'
  required: ReadinessItem<RequiredId>[]
  /** What Ceph does not check, and what must hold before any change all the same. */
  before: ReadinessItem<BeforeId>[]
  recommended: ReadinessItem<RecommendedId>[]
  /** What is left to do by hand, done steps left out. */
  steps: ReadinessItem<StepId>[]
}

export interface StretchNode {
  node: string
  osds: number
}

/** Round trip Proxmox VE accepts: its guide between the two sites, its Corosync requirements between all nodes. */
export const MAX_LATENCY_MS = 5
/** Nodes asked on each site at most: enough to see a bad path, bounded whatever the size of the cluster. */
export const MAX_NODES_PER_SITE = 3
const STRETCH_COPIES = 4
/** Hosts with OSDs a site needs for its two copies, and to rebuild one of them when a host is lost. */
const MIN_HOSTS = STRETCH_COPIES / 2
const ADVISED_HOSTS = MIN_HOSTS + 1
/** mon election strategy "connectivity" (MonMap.h). */
const CONNECTIVITY = 3
/** CRUSH weights are 16.16 fixed point: compared as Ceph does, not as decimals. */
const WEIGHT_UNIT = 65536

function item<Id extends string>(id: Id, state: ReadinessItem['state'], text: string, values: Values = {}): ReadinessItem<Id> {
  return { id, state, text, values }
}

const passes = (ok: boolean) => (ok ? 'ok' : 'fail')

/** The nodes to place: those of the cluster, and any CRUSH host with OSDs that is none of them. */
export function stretchNodes(inv: CephInventory): StretchNode[] {
  const osds = new Map<string, number>((inv.pveNodes ?? []).map(n => [n, 0]))

  for (const o of inv.osds.list) {
    const node = nodeOf(o.host, inv)

    osds.set(node, (osds.get(node) ?? 0) + 1)
  }

  return [...osds].map(([node, count]) => ({ node, osds: count })).sort((x, y) => natural(x.node, y.node))
}

const nodeOf = (host: string, inv: CephInventory) => resolvePveNode(host, inv.pveNodes) ?? host

/** The nodes whose OSDs are below each bucket of a CRUSH type, whether it holds some or not. */
function nodesByBucket(type: string, inv: CephInventory, crush: CrushMap): { name: string; nodes: string[] }[] {
  const hostOf = new Map(crush.buckets.filter(b => b.type === 'host').flatMap(h => osdsOf(crush, h).map(o => [o.id, h.name] as const)))

  return crush.buckets
    .filter(b => b.type === type)
    .map(b => ({ name: b.name, nodes: [...new Set(osdsOf(crush, b).map(o => hostOf.get(o.id)).filter((h): h is string => h !== undefined).map(h => nodeOf(h, inv)))].sort(natural) }))
    .sort((x, y) => natural(x.name, y.name))
}

type Mon = CephInventory['monitors']['list'][number]

const monNode = (m: Mon, inv: CephInventory) => resolvePveNode(m.host, inv.pveNodes) ?? nodeOf(m.name, inv)

/** The places the cluster already declares, in its CRUSH map and in the location of its monitors. Nothing is guessed from names. */
export function declaredSites(inv: CephInventory, crush: CrushMap): SiteChoices {
  const out: SiteChoices = Object.fromEntries(stretchNodes(inv).map(n => [n.node, null]))

  for (const type of SITE_TYPES) {
    const held = nodesByBucket(type, inv, crush).filter(b => b.nodes.length > 0)

    if (held.length !== 2) continue
    held.forEach((b, i) => b.nodes.forEach(n => { out[n] = i === 0 ? 'a' : 'b' }))

    for (const m of inv.monitors.list) {
      const at = m.crushLocation?.[type]
      const node = monNode(m, inv)

      if (!at || out[node]) continue
      if (at === held[0].name) out[node] = 'a'
      else out[node] = at === held[1].name ? 'b' : 'tie'
    }

    return out
  }

  return out
}

interface SiteMatch {
  type: string
  a: string
  b: string
  count: number
}

interface Context {
  inv: CephInventory
  crush: CrushMap
  reading: StretchReading
  nearfull: number
  placeOf: (host: string) => SiteChoice | null
  nodesAt: Record<SiteChoice, string[]>
  unplaced: string[]
  mons: Record<SiteChoice, Mon[]>
  /** The two CRUSH buckets that match the choice, null until they exist. A third bucket of their type makes the count more than 2. */
  match: SiteMatch | null
  rule: CrushRule | null
}

/* ---- What Ceph refuses ---- */

function checkMons({ inv, mons }: Context): ReadinessItem<RequiredId> {
  const total = inv.monitors.list.length

  if (total === 0) return item('mons', 'unknown', 'unread')

  const { a, b, tie } = mons
  const values = { a: a.length, b: b.length, tie: tie.length }
  const none = total - a.length - b.length - tie.length

  if (none > 0) return item('mons', 'fail', 'unplaced', { ...values, none })

  return item('mons', passes(a.length > 0 && b.length > 0 && tie.length === 1), 'counts', values)
}

function siteWeight(ctx: Context, site: SiteChoice): number | null {
  const osds = ctx.crush.buckets.filter(b => b.type === 'host' && ctx.placeOf(b.name) === site).flatMap(h => osdsOf(ctx.crush, h))

  if (osds.some(o => o.weight === undefined)) return null

  return osds.reduce((n, o) => n + Math.round((o.weight ?? 0) * WEIGHT_UNIT), 0)
}

/** Ceph 20.2.2 accepts sites whose weights differ by a tenth of the lighter one (mon_stretch_max_bucket_weight_delta); older ones want them equal. */
const WEIGHT_TOLERANCE = 0.1
const TOLERANT_SINCE = [20, 2, 2]

/** Whether every monitor accepts uneven sites; null when a version is not known. The oldest one decides during an upgrade. */
function weightTolerant(inv: CephInventory): boolean | null {
  const versions = inv.monitors.list.map(m => /^(\d+)\.(\d+)\.(\d+)/.exec(m.version ?? '')?.slice(1).map(Number) ?? null)

  if (versions.length === 0 || versions.includes(null)) return null

  return versions.every(v => {
    const i = TOLERANT_SINCE.findIndex((n, at) => v![at] !== n)

    return i === -1 || v![i] > TOLERANT_SINCE[i]
  })
}

function checkWeight(ctx: Context): ReadinessItem<RequiredId> {
  const a = siteWeight(ctx, 'a')
  const b = siteWeight(ctx, 'b')

  if (a === null || b === null) return item('weight', 'unknown', 'unread')
  if (a === 0 || b === 0) return item('weight', 'fail', 'empty', { site: a === 0 ? 'a' : 'b' })
  if (a === b) return item('weight', 'ok', 'same', { weight: a / WEIGHT_UNIT })

  const values = { a: a / WEIGHT_UNIT, b: b / WEIGHT_UNIT, ratio: WEIGHT_TOLERANCE }

  if (Math.abs(a - b) > WEIGHT_TOLERANCE * Math.min(a, b)) return item('weight', 'fail', 'far', values)

  const tolerant = weightTolerant(ctx.inv)

  if (tolerant === null) return item('weight', 'unknown', 'version', values)

  return tolerant ? item('weight', 'ok', 'close', values) : item('weight', 'fail', 'differs', values)
}

const poolsUnread = (inv: CephInventory) => inv.unread?.includes('pools') === true
const isReplicated = (p: CephInventory['pools']['list'][number]) => p.type === 'replicated'

function checkReplicated({ inv }: Context): ReadinessItem<RequiredId> {
  if (poolsUnread(inv)) return item('replicated', 'unknown', 'unread')

  const erasure = inv.pools.list.filter(p => !isReplicated(p)).map(p => p.name)

  return erasure.length > 0 ? item('replicated', 'fail', 'erasure', { names: erasure, count: erasure.length }) : item('replicated', 'ok', 'all', { count: inv.pools.list.length })
}

/** The pools that do not have the default size. */
function resizedPools(inv: CephInventory, { defaults }: StretchReading) {
  return defaults ? inv.pools.list.filter(p => isReplicated(p) && (p.size !== defaults.size || p.minSize !== defaults.minSize)) : []
}

/** A pool of another size is refused too, unless it already uses the rule stretch mode is given. */
function checkPoolSize({ inv, reading, rule }: Context): ReadinessItem<RequiredId> {
  if (poolsUnread(inv) || !reading.defaults) return item('poolSize', 'unknown', 'unread')

  const { size, minSize } = reading.defaults
  const other = resizedPools(inv, reading).filter(p => p.crushRule !== rule?.id).map(p => p.name)

  return other.length > 0 ? item('poolSize', 'fail', 'other', { size, minSize, names: other, count: other.length }) : item('poolSize', 'ok', 'all', { size, minSize })
}

/* ---- What Ceph would accept, at the risk of the data ---- */

/** Scrubs and snapshot trims are normal life: only "active" and "clean" count. */
function checkPgs({ inv }: Context): ReadinessItem<BeforeId> {
  const states = inv.pgs?.states ?? []

  if (states.length === 0) return inv.pools.list.length === 0 && !poolsUnread(inv) ? item('pgs', 'ok', 'all', { count: 0 }) : item('pgs', 'unknown', 'unread')

  const sum = (list: typeof states) => list.reduce((n, s) => n + s.count, 0)
  const unclean = sum(states.filter(s => !['active', 'clean'].every(w => s.state_name.split('+').includes(w))))

  return unclean > 0 ? item('pgs', 'fail', 'unclean', { count: unclean }) : item('pgs', 'ok', 'all', { count: sum(states) })
}

function checkHealth({ inv }: Context): ReadinessItem<BeforeId> {
  const { status, checks } = inv.health ?? {}
  const state = status === undefined ? undefined : ({ HEALTH_OK: 'ok', HEALTH_WARN: 'warn', HEALTH_ERR: 'fail' } as const)[status]

  if (!state) return item('health', 'unknown', 'unread')

  return item('health', state, state === 'ok' ? 'ok' : 'issues', { status: String(status), names: (checks ?? []).map(c => c.name), count: (checks ?? []).length })
}

const hostsOf = ({ inv, crush, placeOf }: Context, s: SiteChoice) => osdNodes(inv, crush).filter(n => placeOf(n) === s).length

function checkHosts(ctx: Context): ReadinessItem<BeforeId> {
  const values = { a: hostsOf(ctx, 'a'), b: hostsOf(ctx, 'b') }
  const fewest = Math.min(values.a, values.b)

  if (fewest < MIN_HOSTS) return item('hosts', 'fail', 'few', values)

  return fewest < ADVISED_HOSTS ? item('hosts', 'warn', 'tight', values) : item('hosts', 'ok', 'counts', values)
}

/* ---- What the Proxmox VE guide asks for ---- */

/** The nodes of a site the measure did not reach, when fewer were reached than it asks. */
function unmeasured(nodes: string[], pairs: LatencyPair[]): string[] {
  const missing = nodes.filter(n => !pairs.some(p => p.from === n || p.to === n))

  return nodes.length - missing.length < Math.min(nodes.length, MAX_NODES_PER_SITE) ? missing : []
}

/** `between`: whether two places are those the measure is about. */
function judgeLatency(id: 'latency' | 'tieLatency', { pairs, error }: LatencyReading, { placeOf, nodesAt }: Context, between: (places: (SiteChoice | null)[]) => boolean): ReadinessItem<RecommendedId> {
  if (error) return item(id, 'unknown', error)
  // A node moved to another place since the measure: these figures are about something else.
  if (pairs.some(p => !between([placeOf(p.from), placeOf(p.to)]))) return item(id, 'unknown', 'moved')

  const answered = pairs.filter((p): p is LatencyPair & { avgMs: number; maxMs: number } => p.avgMs !== null && p.maxMs !== null)
  const silent = [...new Set(pairs.filter(p => p.avgMs === null).map(p => p.to))].sort(natural)

  if (answered.length === 0) return item(id, 'unknown', 'silent', { names: silent })

  const values = { avg: Math.max(...answered.map(p => p.avgMs)), max: Math.max(...answered.map(p => p.maxMs)), limit: MAX_LATENCY_MS }
  const loss = Math.max(...answered.map(p => p.lossPct))

  if (loss > 0) return item(id, 'fail', 'loss', { ...values, loss })
  if (values.avg > MAX_LATENCY_MS) return item(id, 'fail', 'figures', values)
  if (silent.length > 0) return item(id, 'unknown', 'silent', { names: silent })

  const missing = [...unmeasured(nodesAt.a, pairs), ...unmeasured(nodesAt.b, pairs)]

  return missing.length > 0 ? item(id, 'unknown', 'partial', { ...values, names: missing }) : item(id, 'ok', 'figures', values)
}

const checkLatency = (ctx: Context) => judgeLatency('latency', ctx.reading.latency, ctx, places => places.includes('a') && places.includes('b'))

/** The tie-breaker votes in Corosync like any node. Nothing to say without one: the monitors are refused already. */
function checkTie(ctx: Context): ReadinessItem<RecommendedId>[] {
  const { reading: { tie, tieLatency }, nodesAt } = ctx

  if (nodesAt.tie.length === 0) return []
  if (!tie || !tieLatency || !nodesAt.tie.includes(tie.node)) return [item('tieLatency', 'unknown', 'moved'), item('tieGuests', 'unknown', 'moved')]

  return [judgeLatency('tieLatency', tieLatency, ctx, places => places.includes('tie') && (places.includes('a') || places.includes('b'))), checkTieGuests(tie)]
}

function checkTieGuests({ guests, resources, storages }: TieReading): ReadinessItem<RecommendedId> {
  const said = (text: string, names: string[]) => item('tieGuests' as const, 'fail', text, { names, count: names.length })

  if (guests && guests.length > 0) return said('running', guests)
  if (resources && resources.length > 0) return said('resources', resources)
  if (storages && storages.length > 0) return said('storages', storages)

  return guests && resources && storages ? item('tieGuests', 'ok', 'none') : item('tieGuests', 'unknown', 'unread')
}

function checkLinks({ reading: { links } }: Context): ReadinessItem<RecommendedId> {
  return links === null ? item('links', 'unknown', 'unread') : item('links', passes(links > 1), 'count', { count: links })
}

/** Rules bound to a device class: those of the pools, which stretch mode moves to its own rule, and the only one that could be given to it. */
function checkRuleClass({ inv, crush, match, rule }: Context): ReadinessItem<RecommendedId> {
  if (poolsUnread(inv)) return item('ruleClass', 'unknown', 'unread')

  const used = new Set(inv.pools.list.filter(isReplicated).map(p => p.crushRule))
  const candidate = match && !rule ? crush.rules.find(r => hasClass(r) && twoCopiesPerSite(r, crush, match)) : undefined
  const names = crush.rules.filter(r => hasClass(r) && (used.has(r.id) || r === candidate)).map(r => r.name)

  return names.length > 0 ? item('ruleClass', 'fail', 'classed', { names, count: names.length }) : item('ruleClass', 'ok', 'none')
}

function checkNodes({ nodesAt, unplaced }: Context): ReadinessItem<RecommendedId> {
  if (unplaced.length > 0) return item('nodes', 'fail', 'unplaced', { names: unplaced, count: unplaced.length })

  return item('nodes', passes(nodesAt.a.length === nodesAt.b.length), 'counts', { a: nodesAt.a.length, b: nodesAt.b.length })
}

function checkMonsPerSite({ inv, mons }: Context): ReadinessItem<RecommendedId> {
  if (inv.monitors.list.length === 0) return item('monsPerSite', 'unknown', 'unread')

  const [a, b] = [mons.a.length, mons.b.length]

  return item('monsPerSite', passes(a === b && a >= 2 && a <= 3), 'counts', { a, b })
}

const osdsUnread = (inv: CephInventory) => inv.unread?.includes('osds') === true

function checkOsdsOutside({ inv, placeOf }: Context): ReadinessItem<RecommendedId> {
  if (osdsUnread(inv)) return item('osdsOutside', 'unknown', 'unread')

  const inSite = (host: string) => placeOf(host) === 'a' || placeOf(host) === 'b'
  const hosts = [...new Set(inv.osds.list.map(o => o.host).filter(h => !inSite(h)))].sort(natural)

  return hosts.length > 0 ? item('osdsOutside', 'fail', 'outside', { names: hosts, count: hosts.length }) : item('osdsOutside', 'ok', 'none')
}

/** Any other class, a missing one included, says nothing about the disk. */
const FLASH_CLASSES = ['ssd', 'nvme']

function checkFlash({ inv }: Context): ReadinessItem<RecommendedId> {
  if (osdsUnread(inv)) return item('flash', 'unknown', 'unread')

  const hdd = inv.osds.list.filter(o => o.deviceClass === 'hdd').map(o => o.name).sort(natural)

  if (hdd.length > 0) return item('flash', 'fail', 'hdd', { names: hdd, count: hdd.length })

  const unclassed = inv.osds.list.filter(o => !FLASH_CLASSES.includes(o.deviceClass)).map(o => o.name).sort(natural)

  if (unclassed.length > 0) return item('flash', 'unknown', 'unclassed', { names: unclassed, count: unclassed.length })

  return item('flash', 'ok', 'all', { count: inv.osds.list.length })
}

function checkManagers({ inv, placeOf }: Context): ReadinessItem<RecommendedId> {
  const { active, standbys } = inv.managers
  const hosts = [...(active ? [active.host] : []), ...standbys.map(m => m.host)]

  if (hosts.length === 0) return item('managers', 'unknown', 'unread')

  const places = new Set(hosts.map(placeOf))
  const missing = (['a', 'b'] as const).filter(s => !places.has(s))

  if (missing.length === 0) return item('managers', 'ok', 'both')

  return missing.length === 2 ? item('managers', 'fail', 'neither') : item('managers', 'fail', 'missing', { site: missing[0] })
}

/**
 * Four copies, two on each site, of what the pools hold today: how full each site would be, then how full the other hosts of
 * a site would be once they hold the copies of a lost one. Too few hosts for either is said by checkHosts.
 */
function checkRoom(ctx: Context): ReadinessItem<RecommendedId>[] {
  const { inv, placeOf, nearfull } = ctx
  const hosts = Math.min(hostsOf(ctx, 'a'), hostsOf(ctx, 'b'))

  if (osdsUnread(inv) || poolsUnread(inv)) return [item('room', 'unknown', 'unread')]
  if (hosts < MIN_HOSTS) return []

  const perHost = (s: SiteChoice) => {
    const out = new Map<string, number>()

    for (const o of inv.osds.list) if (placeOf(o.host) === s) out.set(o.host, (out.get(o.host) ?? 0) + o.totalBytes)

    return [...out.values()]
  }
  const sum = (list: number[]) => list.reduce((n, v) => n + v, 0)
  const sites = [perHost('a'), perHost('b')]
  const smallest = Math.min(...sites.map(sum))

  if (smallest <= 0) return [item('room', 'unknown', 'unread')]

  const added = inv.pools.list.filter(p => isReplicated(p) && p.size > 0).reduce((n, p) => n + p.bytesUsed * (STRETCH_COPIES / p.size - 1), 0)
  const held = (inv.capacity.rawUsedBytes + added) / 2
  const judge = (id: 'room' | 'rebuild', capacity: number) => item(id, passes(held / capacity < nearfull), 'after', { ratio: held / capacity })
  const room = judge('room', smallest)

  return hosts < ADVISED_HOSTS ? [room] : [room, judge('rebuild', Math.min(...sites.map(s => sum(s) - Math.max(...s))))]
}

/* ---- What is left to do by hand ---- */

const sameNodes = (x: string[], y: string[]) => x.length === y.length && x.every((n, i) => n === y[i])

/** The nodes whose host bucket holds OSDs. */
const osdNodes = (inv: CephInventory, crush: CrushMap) => [...new Set(crush.buckets.filter(b => b.type === 'host' && osdsOf(crush, b).length > 0).map(b => nodeOf(b.name, inv)))].sort(natural)

/** The CRUSH types whose two buckets hold the nodes of the two sites, the widest first, and how many buckets each type has. */
function matchingSites(inv: CephInventory, crush: CrushMap, a: string[], b: string[]): SiteMatch[] {
  return SITE_TYPES.flatMap(type => {
    const buckets = nodesByBucket(type, inv, crush)
    const held = buckets.filter(x => x.nodes.length > 0)
    const [forA, forB] = [a, b].map(nodes => held.find(x => sameNodes(x.nodes, nodes)))

    return held.length === 2 && forA && forB ? [{ type, a: forA.name, b: forB.name, count: buckets.length }] : []
  })
}

/** The sites and the rule stretch mode would be given: the type the rules and the monitors already use, the rule that holds the pools of another size. */
function chooseSites(inv: CephInventory, crush: CrushMap, matches: SiteMatch[], resized: { crushRule?: number }[]): { match: SiteMatch | null; rule: CrushRule | null } {
  const held = (r: CrushRule) => resized.filter(p => p.crushRule === r.id).length
  const options = matches.map(match => {
    const rules = crush.rules.filter(r => !hasClass(r) && twoCopiesPerSite(r, crush, match)).sort((x, y) => held(y) - held(x))
    const used = Number(rules.length > 0) + Number(inv.monitors.list.some(m => m.crushLocation?.[match.type]))

    return { match, rule: rules[0] ?? null, used, exact: Number(match.count === 2) }
  })

  return options.sort((x, y) => y.used - x.used || y.exact - x.exact)[0] ?? { match: null, rule: null }
}

/**
 * Two copies on each site because the rule picks the sites, or takes each in turn. The count alone is not enough: a plain
 * rule by host puts at most two copies on a site of two hosts, and stops doing so with the next host.
 */
function twoCopiesPerSite(rule: CrushRule, crush: CrushMap, pair: SiteMatch): boolean {
  const names = new Set([pair.a, pair.b])
  const picksSites = ruleSegments(rule)?.every(s => s.chooses[0]?.type === pair.type || names.has(s.take.item ?? ''))

  return rule.type === 'replicated' && picksSites === true && [...names].every(s => copiesInSite(rule, STRETCH_COPIES, s, crush) === 2)
}

const hasClass = (rule: CrushRule) => rule.steps.some(s => s.deviceClass !== undefined)

const stepRule = ({ rule }: Context): ReadinessItem<StepId> => item('rule', passes(rule !== null), 'todo')

function stepMonLocations({ inv, mons, match }: Context): ReadinessItem<StepId> {
  const total = inv.monitors.list.length

  if (total === 0) return item('monLocations', 'unknown', 'unread')

  const at = (m: Mon) => (match ? m.crushLocation?.[match.type] : SITE_TYPES.map(k => m.crushLocation?.[k]).find(Boolean))
  const done = match
    ? mons.a.filter(m => at(m) === match.a).length + mons.b.filter(m => at(m) === match.b).length + mons.tie.filter(m => at(m) && at(m) !== match.a && at(m) !== match.b).length
    : inv.monitors.list.filter(m => at(m)).length

  return item('monLocations', passes(done === total), 'count', { done, total })
}

function stepElection({ inv }: Context): ReadinessItem<StepId> {
  const strategy = inv.stretch?.electionStrategy

  return typeof strategy === 'number' ? item('election', passes(strategy === CONNECTIVITY), 'todo') : item('election', 'unknown', 'unread')
}

/** Whether both sites hold a node: below that, there is nothing to check. */
export function sitesChosen(choices: SiteChoices): boolean {
  const places = new Set(Object.values(choices))

  return places.has('a') && places.has('b')
}

/** How many points of an answer decide its level: those to fix, those not checked, those to look at. */
export function readinessCounts({ required, before, recommended }: Pick<Readiness, 'required' | 'before' | 'recommended'>) {
  const blocking: ReadinessItem[] = [...required, ...before]
  const count = (list: ReadinessItem[], state: ReadinessItem['state']) => list.filter(c => c.state === state).length

  return { notReady: count(blocking, 'fail'), unknown: count([...blocking, ...recommended], 'unknown'), warnings: count(blocking, 'warn') + count(recommended, 'fail') }
}

const levelOf = (counts: ReturnType<typeof readinessCounts>): Readiness['level'] =>
  (['notReady', 'unknown', 'warnings'] as const).find(level => counts[level] > 0) ?? 'ready'

export function stretchReadiness(given: CephInventory, crush: CrushMap, choices: SiteChoices, reading: StretchReading, nearfull: number): Readiness {
  // PVE also lists the monitors ceph.conf names that never joined: only those of the monmap have a rank.
  const inv = { ...given, monitors: { ...given.monitors, list: given.monitors.list.filter(m => typeof m.rank === 'number') } }
  const nodes = stretchNodes(inv)
  const placeOf = (host: string) => choices[nodeOf(host, inv)] ?? null
  const at = (s: SiteChoice) => nodes.filter(n => choices[n.node] === s)
  const monsAt = (s: SiteChoice) => inv.monitors.list.filter(m => choices[monNode(m, inv)] === s)
  const withOsds = (s: SiteChoice) => osdNodes(inv, crush).filter(n => choices[n] === s)
  const { match, rule } = chooseSites(inv, crush, matchingSites(inv, crush, withOsds('a'), withOsds('b')), resizedPools(inv, reading))
  const ctx: Context = {
    inv, crush, reading, nearfull, placeOf, match, rule,
    nodesAt: { a: at('a').map(n => n.node), b: at('b').map(n => n.node), tie: at('tie').map(n => n.node) },
    unplaced: nodes.filter(n => !choices[n.node]).map(n => n.node),
    mons: { a: monsAt('a'), b: monsAt('b'), tie: monsAt('tie') },
  }
  // Sites not declared yet are a step to do; a third one, even empty, is a refusal.
  const extra = match && match.count !== 2 ? [item('crushSites' as const, 'fail', 'extra', { type: match.type, count: match.count })] : []
  const required = [checkMons(ctx), ...extra, checkWeight(ctx), checkReplicated(ctx), checkPoolSize(ctx)]
  const before = [checkPgs(ctx), checkHealth(ctx), checkHosts(ctx)]
  const recommended = [checkLatency(ctx), ...checkTie(ctx), checkLinks(ctx), checkNodes(ctx), checkMonsPerSite(ctx), checkOsdsOutside(ctx), checkFlash(ctx), checkRuleClass(ctx), checkManagers(ctx), ...checkRoom(ctx)]
  const steps = [...(match ? [] : [item('crushSites' as const, 'fail', 'todo')]), stepRule(ctx), stepMonLocations(ctx), stepElection(ctx)].filter(s => s.state !== 'ok')

  return { level: levelOf(readinessCounts({ required, before, recommended })), required, before, recommended, steps }
}
