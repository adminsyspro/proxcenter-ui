import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { parseCrushMap, type CrushRule, type CrushStep } from './crushRules'
import { copiesInSite, corosyncMargin, degradedCount, isMultiSiteCandidate, parseCrushLocation, siteLayout, siteTolerance } from './siteTolerance'
import type { CephCrushNode, CephInventory } from './types'

const TYPES = ['osd', 'host', 'chassis', 'rack', 'row', 'pdu', 'pod', 'room', 'datacenter', 'zone', 'region', 'root']

type Topology = Record<string, Record<string, number[]>>

const take = (item = 'default'): CrushStep => ({ op: 'take', item })
const step = (op: string, num: number, type: string): CrushStep => ({ op, num, type })
const emit: CrushStep = { op: 'emit' }
const BY_SITE = [take(), step('chooseleaf_firstn', 0, 'datacenter'), emit]
const BY_HOST = [take(), step('chooseleaf_firstn', 0, 'host'), emit]
const STRETCH = [take(), step('choose_firstn', 0, 'datacenter'), step('chooseleaf_firstn', 2, 'host'), emit]
const rule = (id: number, steps: CrushStep[]): CrushRule => ({ id, name: `r${id}`, type: 'replicated', steps })

function crushOf(topology: Topology, rules: CrushRule[], siteType = 'datacenter') {
  const buckets: ReturnType<typeof parseCrushMap>['buckets'] = []
  let next = -2
  const sites = Object.entries(topology).map(([site, hosts]) => {
    const children = Object.entries(hosts).map(([host, osds]) => {
      for (const id of osds) buckets.push({ id, name: `osd.${id}`, type: 'osd', children: [], deviceClass: 'nvme' })
      const id = next--

      buckets.push({ id, name: host, type: 'host', children: osds })

      return id
    })
    const id = next--

    buckets.push({ id, name: site, type: siteType, children })

    return id
  })

  buckets.push({ id: -1, name: 'default', type: 'root', children: sites })

  return { buckets, rules, types: TYPES }
}

interface InvOptions {
  pools?: { name: string; size: number; minSize: number; crushRule: number }[]
  downOsds?: number[]
  /** Monitor name -> its host, or a location, and whether it is in quorum. */
  mons?: { name: string; host?: string; inQuorum?: boolean; crushLocation?: Record<string, string> | null }[]
  stretch?: CephInventory['stretch']
  corosync?: CephInventory['corosync']
  ha?: CephInventory['ha']
  /** Nodes powered off; those of the OSDs that are down when absent. */
  offline?: string[]
  siteType?: string
}

function invOf(topology: Topology, o: InvOptions = {}): CephInventory {
  const hosts = Object.values(topology).flatMap(h => Object.entries(h))
  const osds = hosts.flatMap(([host, ids]) => ids.map(id => ({ id, name: `osd.${id}`, host, up: !o.downOsds?.includes(id), in: true })))
  const crushTree: CephCrushNode[] = [{
    id: -1, name: 'default', type: 'root',
    children: Object.entries(topology).map(([site, hs], i) => ({
      id: -100 - i, name: site, type: o.siteType ?? 'datacenter',
      children: Object.entries(hs).map(([h, ids], j) => ({ id: -200 - i * 10 - j, name: h, type: 'host', children: ids.map(id => ({ id, name: `osd.${id}`, type: 'osd' })) })),
    })),
  }]
  const mons = (o.mons ?? Object.values(topology).map(h => ({ name: Object.keys(h)[0] }))).map((m: NonNullable<InvOptions['mons']>[number]) => ({
    name: m.name, host: m.host ?? m.name, addr: '', inQuorum: m.inQuorum ?? true, leader: false, storeStats: null, crushLocation: m.crushLocation ?? null,
  }))
  const pools = o.pools ?? [{ name: 'vm', size: 3, minSize: 2, crushRule: 1 }]

  const offline = o.offline ?? hosts.filter(([, ids]) => ids.length > 0 && ids.every(id => o.downOsds?.includes(id))).map(([h]) => h)

  return {
    pveNodes: hosts.map(([h]) => h),
    pveNodeStatus: Object.fromEntries(hosts.map(([h]) => [h, offline.includes(h) ? 'offline' : 'online'])),
    osds: { total: osds.length, list: osds },
    monitors: { total: mons.length, inQuorum: mons.filter(m => m.inQuorum).length, quorumNames: [], list: mons },
    pools: { total: pools.length, list: pools },
    crushTree,
    stretch: o.stretch ?? { enabled: false, tiebreaker: null, degraded: false, recovering: false },
    corosync: o.corosync === undefined ? { nodes: hosts.map(([name]) => ({ name, votes: 1, online: true })), qdevice: false } : o.corosync,
    ha: o.ha,
  } as unknown as CephInventory
}

const AZ3: Topology = { a: { n1: [0, 1] }, b: { n2: [2, 3] }, c: { n3: [4, 5] } }
const TWO_SITES: Topology = { a: { n1: [0], n2: [1] }, b: { n3: [2], n4: [3] } }
const RULES = [rule(0, BY_HOST), rule(1, BY_SITE), rule(2, STRETCH)]

function verdict(topology: Topology, o: InvOptions = {}, degraded = 0, rules = RULES) {
  const crush = crushOf(topology, rules, o.siteType)
  const inv = invOf(topology, o)
  const layout = siteLayout(inv, crush)

  if (!layout) throw new Error('no layout')

  return siteTolerance(inv, degraded, crush, layout)
}

const STRETCH_ON = { enabled: true, tiebreaker: 'n5', degraded: false, recovering: false }
const STRETCH_MONS = [
  { name: 'n1', crushLocation: { datacenter: 'a' } }, { name: 'n2', crushLocation: { datacenter: 'a' } },
  { name: 'n3', crushLocation: { datacenter: 'b' } }, { name: 'n4', crushLocation: { datacenter: 'b' } },
  { name: 'n5', crushLocation: { datacenter: 'c' } },
]
const STRETCH_VOTES = { nodes: ['n1', 'n2', 'n3', 'n4', 'n5'].map(name => ({ name, votes: 1, online: true })), qdevice: false }
const STRETCH_POOLS = [{ name: 'vm', size: 4, minSize: 2, crushRule: 2 }]
const STRETCHED: InvOptions = { stretch: STRETCH_ON, mons: STRETCH_MONS, corosync: STRETCH_VOTES, pools: STRETCH_POOLS }

describe('parseCrushLocation', () => {
  it('reads the text form of the monmap and the object form', () => {
    expect(parseCrushLocation('{datacenter=a}')).toEqual({ datacenter: 'a' })
    expect(parseCrushLocation('{datacenter=a,rack=r1}')).toEqual({ datacenter: 'a', rack: 'r1' })
    expect(parseCrushLocation({ datacenter: 'a' })).toEqual({ datacenter: 'a' })
  })

  it('reads the list of pairs of Ceph 20', () => {
    expect(parseCrushLocation([{ key: 'datacenter', val: 'witness' }])).toEqual({ datacenter: 'witness' })
    expect(parseCrushLocation([{ key: 'datacenter', val: 'a' }, { key: 'rack', val: 'r1' }, null, { key: 'x' }])).toEqual({ datacenter: 'a', rack: 'r1' })
  })

  it('is null when there is no location', () => {
    for (const v of ['{}', '', null, undefined, {}, 3, []]) expect(parseCrushLocation(v)).toBeNull()
  })
})

describe('isMultiSiteCandidate', () => {
  it('is true for two sites that hold OSDs, or in stretch mode', () => {
    expect(isMultiSiteCandidate(invOf(AZ3))).toBe(true)
    expect(isMultiSiteCandidate({ ...invOf({ a: { n1: [0] } }), stretch: STRETCH_ON })).toBe(true)
  })

  it('is false for one site, for racks and for sites without OSD', () => {
    expect(isMultiSiteCandidate(invOf({ a: { n1: [0], n2: [1] } }))).toBe(false)
    expect(isMultiSiteCandidate(invOf(AZ3, { siteType: 'rack' }))).toBe(false)
    expect(isMultiSiteCandidate(invOf({ a: { n1: [0] }, b: { n2: [] } }))).toBe(false)
  })

  it('reads each bucket once, however deep the sites are nested', () => {
    let reads = 0
    const node = (id: number, type: string, children: CephCrushNode[]): CephCrushNode => ({
      id, name: `b${id}`, type,
      get children() {
        reads += 1

        return children
      },
    })
    let tree = node(0, 'host', [])

    for (let i = 1; i <= 200; i += 1) tree = node(i, 'datacenter', [tree])
    expect(isMultiSiteCandidate({ crushTree: [tree], stretch: undefined })).toBe(false)
    expect(reads).toBeLessThan(1000)
  })
})

describe('siteLayout', () => {
  it('groups the hosts and OSDs of each site', () => {
    const l = siteLayout(invOf(AZ3, { downOsds: [4, 5] }), crushOf(AZ3, RULES))

    expect(l).toMatchObject({ type: 'datacenter', stretch: false, tiebreaker: null })
    expect(l?.sites).toEqual([
      { name: 'a', hosts: ['n1'], osdIds: [0, 1], osdUp: 2, lost: false, nodes: 1, nodesUp: 1 },
      { name: 'b', hosts: ['n2'], osdIds: [2, 3], osdUp: 2, lost: false, nodes: 1, nodesUp: 1 },
      { name: 'c', hosts: ['n3'], osdIds: [4, 5], osdUp: 0, lost: true, nodes: 1, nodesUp: 0 },
    ])
  })

  it('is null when no pool spreads its copies over the sites', () => {
    const inv = invOf(AZ3, { pools: [{ name: 'vm', size: 3, minSize: 2, crushRule: 0 }] })

    expect(siteLayout(inv, crushOf(AZ3, RULES))).toBeNull()
  })

  it('shows the sites of a stretch cluster whatever the rules', () => {
    const inv = invOf(TWO_SITES, { ...STRETCHED, pools: [{ name: 'vm', size: 3, minSize: 2, crushRule: 0 }] })

    expect(siteLayout(inv, crushOf(TWO_SITES, RULES))).toMatchObject({ type: 'datacenter', stretch: true, tiebreaker: 'n5' })
  })
})

describe('copiesInSite', () => {
  const crush = crushOf(TWO_SITES, RULES)

  it('counts the worst case of each kind of rule', () => {
    expect(copiesInSite(rule(1, BY_SITE), 3, 'a', crush)).toBe(1)
    expect(copiesInSite(rule(2, STRETCH), 4, 'a', crush)).toBe(2)
    // By host: every copy may land on the hosts of one site, never more than it has.
    expect(copiesInSite(rule(0, BY_HOST), 3, 'a', crush)).toBe(2)
    expect(copiesInSite(rule(0, BY_HOST), 1, 'a', crush)).toBe(1)
    expect(copiesInSite(rule(3, [take(), step('chooseleaf_firstn', 0, 'osd'), emit]), 3, 'a', crush)).toBe(2)
  })

  it('reads the rule of the Ceph documentation, one take per site', () => {
    const doc = rule(4, [take('a'), step('chooseleaf_firstn', 2, 'host'), emit, take('b'), step('chooseleaf_firstn', 2, 'host'), emit])

    expect(copiesInSite(doc, 4, 'a', crush)).toBe(2)
    expect(copiesInSite(doc, 4, 'b', crush)).toBe(2)
    expect(copiesInSite(doc, 3, 'b', crush)).toBe(1)
  })

  it('is null for a rule it cannot read', () => {
    expect(copiesInSite(rule(5, [take(), step('choose_msr', 0, 'host'), emit]), 3, 'a', crush)).toBeNull()
    expect(copiesInSite(rule(6, [take('gone'), step('chooseleaf_firstn', 0, 'host'), emit]), 3, 'a', crush)).toBeNull()
    expect(copiesInSite(rule(7, [emit]), 3, 'a', crush)).toBeNull()
  })

  it('reads the stretch rule of a decompiled map', () => {
    const map = parseCrushMap(readFileSync(join(__dirname, '__fixtures__', 'crushmap-stretch.txt'), 'utf8'))

    expect(copiesInSite(map.rules[0], 4, 'dc1', map)).toBe(2)
  })
})

describe('siteTolerance', () => {
  it('says that a healthy 3 AZ cluster can lose a site', () => {
    expect(verdict(AZ3)).toMatchObject({
      level: 'ok', lostSites: [],
      pools: { state: 'ok', site: null, names: [], unread: [] }, mons: { state: 'ok', site: null, names: [] }, corosync: { state: 'ok', site: null, names: [] },
    })
  })

  it('says that a healthy stretch cluster can lose a site', () => {
    expect(verdict(TWO_SITES, STRETCHED).level).toBe('ok')
  })

  it('names the pool that would stop', () => {
    const v = verdict(
      { a: { n1: [0], n2: [1] }, b: { n3: [2], n4: [3] }, c: { n5: [4] } },
      {
        pools: [{ name: 'vm', size: 3, minSize: 2, crushRule: 1 }, { name: '.mgr', size: 3, minSize: 2, crushRule: 0 }],
        mons: [{ name: 'n1' }, { name: 'n3' }, { name: 'n5' }],
      },
    )

    expect(v.level).toBe('notGuaranteed')
    expect(v.pools).toEqual({ state: 'fail', site: 'a', names: ['.mgr'], unread: [] })
    expect(v.mons.state).toBe('ok')
  })

  it('names the site that carries the majority of the monitors', () => {
    const v = verdict(AZ3, { mons: [{ name: 'm1', host: 'n1' }, { name: 'm2', host: 'n1' }, { name: 'm3', host: 'n2' }] })

    expect(v.level).toBe('notGuaranteed')
    expect(v.mons).toEqual({ state: 'fail', site: 'a', names: ['m1', 'm2'] })
  })

  it('counts a stretch cluster without its tie-breaker as unable to lose a site', () => {
    const v = verdict(TWO_SITES, { ...STRETCHED, mons: STRETCH_MONS.map(m => ({ ...m, inQuorum: m.name !== 'n5' })) })

    expect(v.level).toBe('notGuaranteed')
    expect(v.mons.state).toBe('fail')
  })

  it('names the site that carries the majority of the Corosync votes', () => {
    const v = verdict(AZ3, { corosync: { nodes: [{ name: 'n1', votes: 3, online: true }, { name: 'n2', votes: 1, online: true }, { name: 'n3', votes: 1, online: true }], qdevice: false } })

    expect(v.level).toBe('notGuaranteed')
    expect(v.corosync).toEqual({ state: 'fail', site: 'a', names: ['n1'] })
  })

  it('names a lost site, even once Ceph has rebuilt elsewhere', () => {
    expect(verdict(AZ3, { downOsds: [4, 5] })).toMatchObject({ level: 'lost', lostSites: ['c'] })
    expect(verdict(AZ3, { downOsds: [4, 5] }, 120)).toMatchObject({ level: 'lost', lostSites: ['c'] })
  })

  it('reports a rebuild while every site is there', () => {
    expect(verdict(AZ3, {}, 12).level).toBe('rebuilding')
    expect(verdict(TWO_SITES, { ...STRETCHED, stretch: { ...STRETCH_ON, recovering: true } }).level).toBe('rebuilding')
    expect(verdict(TWO_SITES, { ...STRETCHED, stretch: { ...STRETCH_ON, degraded: true } }).level).toBe('rebuilding')
  })

  it('is never green on missing data', () => {
    expect(verdict(AZ3, { corosync: null })).toMatchObject({ level: 'unknown', corosync: { state: 'unknown' } })
    expect(verdict(AZ3, { corosync: { nodes: [{ name: 'n1', votes: 1, online: true }], qdevice: true } }).level).toBe('unknown')
    expect(verdict(AZ3, { mons: [] })).toMatchObject({ level: 'unknown', mons: { state: 'unknown' } })
    expect(verdict(AZ3, { pools: [{ name: 'vm', size: 3, minSize: 2, crushRule: 1 }, { name: 'x', size: 3, minSize: 2, crushRule: 99 }] }))
      .toMatchObject({ level: 'unknown', pools: { state: 'unknown', unread: ['x'] } })
  })

  it('keeps its verdict on a monitor without a known site only when it holds wherever it is', () => {
    const five = [{ name: 'n1' }, { name: 'n2' }, { name: 'n3' }, { name: 'm4', host: 'elsewhere' }]

    // 4 monitors: losing one site and the unknown one leaves 2 of 4.
    expect(verdict(AZ3, { mons: five }).mons.state).toBe('unknown')
    expect(verdict(AZ3, { mons: [...five, { name: 'm5', host: 'n1' }] }).mons.state).toBe('unknown')
  })

  it('does not vouch for a pool that can leave the sites', () => {
    const nvme = (crush: ReturnType<typeof crushOf>) => {
      crush.buckets.push(
        { id: 90, name: 'osd.90', type: 'osd', children: [] }, { id: -90, name: 'x1', type: 'host', children: [90] },
        { id: -91, name: 'nvme', type: 'root', children: [-90] },
      )

      return crush
    }
    const pools = [{ name: 'vm', size: 3, minSize: 2, crushRule: 1 }, { name: 'fast', size: 3, minSize: 2, crushRule: 8 }]
    const check = (steps: CrushStep[], alter = nvme) => {
      const crush = alter(crushOf(AZ3, [...RULES, rule(8, steps)]))
      const inv = invOf(AZ3, { pools })

      return siteTolerance(inv, 0, crush, siteLayout(inv, crush)!)
    }

    // A second root without sites.
    expect(check([take('nvme'), step('chooseleaf_firstn', 0, 'host'), emit])).toMatchObject({ level: 'unknown', pools: { state: 'unknown', unread: ['fast'] } })
    // One copy in each of two roots: the same place may be a site in both.
    expect(check([take(), step('chooseleaf_firstn', 1, 'datacenter'), emit, take('nvme'), step('chooseleaf_firstn', -1, 'host'), emit]).level).toBe('unknown')
    // Hosts straight under the root: reached by a rule by host, never by a rule by site.
    const stray = (crush: ReturnType<typeof crushOf>) => {
      nvme(crush).buckets.find(b => b.name === 'default')!.children.push(-90)

      return crush
    }

    expect(check(BY_HOST, stray).level).toBe('unknown')
    expect(check(BY_SITE, stray).level).toBe('ok')
  })

  it('ends on a map whose buckets contain each other', () => {
    const crush = crushOf(AZ3, RULES)

    crush.buckets.push({ id: -70, name: 'x', type: 'root', children: [-1, -71] }, { id: -71, name: 'y', type: 'root', children: [-70] })
    const inv = invOf(AZ3)

    expect(siteTolerance(inv, 0, crush, siteLayout(inv, crush)!)).toMatchObject({ level: 'unknown', pools: { unread: ['vm'] } })
  })

  it('counts only the copies the rule can place', () => {
    const v = verdict({ a: { n1: [0] }, b: { n2: [1] } }, { stretch: undefined, mons: [{ name: 'n1' }, { name: 'n2' }] })

    expect(v.pools).toMatchObject({ state: 'fail', names: ['vm'] })
    expect(verdict(AZ3, { pools: [{ name: 'vm', size: 3, minSize: 2, crushRule: 9 }] }, 0, [...RULES, rule(9, [take(), step('choose_firstn', 2, 'datacenter'), step('chooseleaf_firstn', 1, 'host'), emit])]).pools.state).toBe('fail')
  })

  it('checks the datacenters too when the copies are spread over their rooms', () => {
    const rooms: Topology = { r1: { n1: [0] }, r2: { n2: [1] }, r3: { n3: [2] }, r4: { n4: [3] } }
    const crush = crushOf(rooms, [rule(1, [take(), step('chooseleaf_firstn', 0, 'room'), emit])], 'room')
    const id = (name: string) => crush.buckets.find(b => b.name === name)!.id

    crush.buckets.find(b => b.name === 'default')!.children = [-80, -81]
    crush.buckets.push({ id: -80, name: 'A', type: 'datacenter', children: [id('r1'), id('r2')] }, { id: -81, name: 'B', type: 'datacenter', children: [id('r3'), id('r4')] })
    const inv = invOf(rooms, { siteType: 'room', mons: [{ name: 'n1' }, { name: 'n2' }, { name: 'n3' }] })
    const layout = siteLayout(inv, crush)!

    expect(layout.type).toBe('room')
    expect(siteTolerance(inv, 0, crush, layout)).toMatchObject({
      level: 'notGuaranteed', pools: { state: 'fail', site: 'A', names: ['vm'] }, mons: { state: 'fail', site: 'A' },
    })
  })

  it('says nothing of a stretch cluster whose pools or OSDs could not be read', () => {
    const inv = invOf(TWO_SITES, { ...STRETCHED, pools: [] })
    const crush = crushOf(TWO_SITES, RULES)
    const of = (i: CephInventory) => siteTolerance(i, 0, crush, siteLayout(i, crush)!)

    expect(of({ ...inv, unread: ['pools'] })).toMatchObject({ level: 'unknown', pools: { state: 'unknown', unread: [] } })
    expect(of({ ...invOf(TWO_SITES, { ...STRETCHED, downOsds: [0, 1, 2, 3] }), unread: ['osds'] })).toMatchObject({ level: 'unknown', lostSites: [] })
  })

  it('keeps the unread pools apart from the failing ones', () => {
    const v = verdict(AZ3, { pools: [{ name: 'good', size: 3, minSize: 2, crushRule: 1 }, { name: 'bad', size: 3, minSize: 3, crushRule: 1 }, { name: 'x', size: 3, minSize: 2, crushRule: 99 }] })

    expect(v.pools).toMatchObject({ state: 'fail', names: ['bad'], unread: ['x'] })
  })

  it('prefers a proven failure to an unknown', () => {
    expect(verdict(AZ3, { corosync: null, pools: [{ name: 'vm', size: 3, minSize: 3, crushRule: 1 }] }).level).toBe('notGuaranteed')
  })
})

describe('degradedCount', () => {
  const pgs = (...states: [string, number][]) => ({ pgs: { total: 1, states: states.map(([state_name, count]) => ({ state_name, count })) } })
  const live = (degraded: number, ...states: [string, number][]) => ({ recovery: { degraded }, pg: { byState: states.map(([state, count]) => ({ state, count })) } })

  it('counts the placement groups that miss a copy or serve nothing, not those that only move', () => {
    expect(degradedCount(pgs(['active+clean', 30], ['active+clean+scrubbing+deep', 1], ['active+remapped+backfilling', 2]), null)).toBe(0)
    expect(degradedCount(pgs(['active+undersized', 2], ['active+undersized+degraded', 3], ['down', 1]), null)).toBe(6)
  })

  it('prefers the Live read, objects or placement groups', () => {
    expect(degradedCount(pgs(['down', 9]), live(0, ['active+clean', 33]))).toBe(0)
    expect(degradedCount(pgs(), live(12, ['active+clean', 33]))).toBe(12)
    expect(degradedCount(pgs(), live(0, ['down', 2]))).toBe(2)
  })
})

describe('corosyncMargin', () => {
  const votes = (online: number, total: number, qdevice = false) => ({ corosync: { nodes: Array.from({ length: total }, (_, i) => ({ name: `n${i}`, votes: 1, online: i < online })), qdevice } })

  it('counts the votes above the majority of all of them', () => {
    expect([[5, 5], [4, 5], [3, 5], [2, 5], [3, 4]].map(([o, t]) => corosyncMargin(votes(o, t)))).toEqual([2, 1, 0, -1, 0])
  })

  it('says nothing when a vote is not known', () => {
    expect([corosyncMargin({ corosync: null }), corosyncMargin({}), corosyncMargin(votes(0, 0)), corosyncMargin(votes(3, 3, true))]).toEqual([null, null, null, null])
  })
})

describe('siteTolerance, HA memory', () => {
  const ha = (free: Record<string, number>, node: string, mem: number): CephInventory['ha'] => ({
    nodes: Object.entries(free).map(([name, f]) => ({ name, free: f })), guests: [{ id: 'vm:100', label: 'web', node, mem }], together: [], apart: [], unmanaged: 0,
  })
  const SHORT = ha({ n1: 9, n2: 2, n3: 2 }, 'n1', 5)

  it('only lowers a verdict that is green', () => {
    expect(verdict(AZ3, { ha: ha({ n1: 9, n2: 9, n3: 9 }, 'n1', 5) })).toMatchObject({ level: 'ok', ha: { state: 'ok' } })
    expect(verdict(AZ3, { ha: SHORT })).toMatchObject({ level: 'noMemory', ha: { state: 'fail' } })
    expect(verdict(AZ3, { ha: SHORT }, 12).level).toBe('rebuilding')
    expect(verdict(AZ3, { ha: SHORT, corosync: null }).level).toBe('unknown')
    expect(verdict(AZ3, { ha: null })).toMatchObject({ level: 'ok', ha: { state: 'unknown' } })
  })

  it('has nothing to foresee once a site is down', () => {
    expect(verdict(AZ3, { ha: SHORT, downOsds: [0, 1], mons: [{ name: 'n1', inQuorum: false }, { name: 'n2' }, { name: 'n3' }] })).toMatchObject({ level: 'lost', ha: null })
  })
})

describe('siteTolerance, one node of a site or the whole site', () => {
  const SITES: Topology = { a: { n1: [0], n2: [1] }, b: { n3: [2], n4: [3] }, c: { n5: [4], n6: [5] } }
  const ha: CephInventory['ha'] = { nodes: ['n1', 'n3', 'n4', 'n5', 'n6'].map(name => ({ name, free: 9 })), guests: [{ id: 'vm:100', label: 'web', node: 'n1', mem: 5 }], together: [], apart: [], unmanaged: 0 }
  const corosync: CephInventory['corosync'] = { nodes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map(name => ({ name, votes: 1, online: true })), qdevice: false }

  it('does not take a site for lost when one of its nodes is off', () => {
    expect(verdict(SITES, { downOsds: [1], ha, corosync })).toMatchObject({ level: 'ok', lostSites: [], downSites: [], ha: { state: 'ok' } })
  })

  it('tells stopped OSDs on running nodes from a site that is off, and still counts the HA memory', () => {
    expect(verdict(SITES, { downOsds: [0, 1], offline: ['n2'], ha, corosync })).toMatchObject({ level: 'lost', lostSites: ['a'], downSites: [], ha: { state: 'ok' } })
    expect(verdict(SITES, { downOsds: [0, 1], ha, corosync })).toMatchObject({ level: 'lost', lostSites: ['a'], downSites: ['a'], ha: null })
  })

  it('counts a node without OSD in the site of its monitor', () => {
    const topology: Topology = { a: { n1: [0], n2: [] }, b: { n3: [2] }, c: { n5: [4] } }
    const inv = invOf(topology, { downOsds: [0], mons: [{ name: 'n2', crushLocation: { datacenter: 'a' } }, { name: 'n3' }, { name: 'n5' }] })
    const layout = siteLayout(inv, crushOf(topology, RULES))!

    expect(layout.sites.find(s => s.name === 'a')).toMatchObject({ lost: true, nodes: 2, nodesUp: 1 })
  })
})
