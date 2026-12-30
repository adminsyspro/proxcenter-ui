import { describe, expect, it } from 'vitest'

import { parseCrushMap } from './crushRules'
import { declaredSites, sitesChosen, stretchNodes, stretchReadiness, type SiteChoices, type StretchReading } from './stretchReadiness'
import type { CephInventory } from './types'

const TYPES = ['osd', 'host', 'chassis', 'rack', 'row', 'pdu', 'pod', 'room', 'datacenter', 'zone', 'region', 'root'].map((t, i) => `type ${i} ${t}`).join('\n')
const RULE = (id: number, name: string, steps: string) => `rule ${name} {\n id ${id}\n type replicated\n ${steps.split(';').map(s => `step ${s.trim()}`).join('\n ')}\n}`
const HOST_RULE = RULE(0, 'replicated_rule', 'take default; chooseleaf firstn 0 type host; emit')
const STRETCH_RULE = RULE(1, 'stretch_rule', 'take default; choose firstn 0 type datacenter; chooseleaf firstn 2 type host; emit')
const CLASSED = RULE(2, 'classed_rule', 'take default class ssd; choose firstn 0 type datacenter; chooseleaf firstn 2 type host; emit')

/** One OSD per host: osd.0 on n1, osd.1 on n2... `sites`: CRUSH buckets above the hosts. */
function crushMap({ weights = [1, 1, 1, 1], sites = {}, rules = [HOST_RULE], type = 'datacenter' }: { weights?: number[]; sites?: Record<string, string[]>; rules?: string[]; type?: string } = {}) {
  const hosts = weights.map((_, i) => `n${i + 1}`)
  const placed = new Set(Object.values(sites).flat())
  let id = -2

  return parseCrushMap([
    TYPES,
    ...weights.map((_, i) => `device ${i} osd.${i} class ssd`),
    ...weights.map((w, i) => `host n${i + 1} {\n id ${id--}\n item osd.${i} weight ${w.toFixed(5)}\n}`),
    ...Object.entries(sites).map(([s, hs]) => `${type} ${s} {\n id ${id--}\n ${hs.map(h => `item ${h} weight 1.00000`).join('\n ')}\n}`),
    `root default {\n id -1\n ${[...Object.keys(sites), ...hosts.filter(h => !placed.has(h))].map(n => `item ${n} weight 1.00000`).join('\n ')}\n}`,
    ...rules,
  ].join('\n'))
}

const GIB = 2 ** 30

function inventory(over: Record<string, unknown> = {}): CephInventory {
  return {
    pveNodes: ['n1', 'n2', 'n3', 'n4', 'n5'],
    health: { status: 'HEALTH_OK', checks: [], numChecks: 0 },
    pgs: { total: 33, states: [{ state_name: 'active+clean', count: 32 }, { state_name: 'active+clean+scrubbing', count: 1 }] },
    osds: { list: [1, 2, 3, 4].map(i => ({ id: i - 1, name: `osd.${i - 1}`, host: `n${i}`, deviceClass: 'ssd', totalBytes: 100 * GIB })) },
    monitors: { list: [1, 2, 3, 4, 5].map(i => ({ name: `n${i}`, host: `n${i}`, rank: i, crushLocation: null })) },
    managers: { active: { name: 'n1', host: 'n1' }, standbys: [{ name: 'n3', host: 'n3' }] },
    pools: { list: [{ id: 1, name: 'vm', size: 3, minSize: 2, type: 'replicated', crushRule: 0, bytesUsed: 90 * GIB }] },
    capacity: { rawUsedBytes: 90 * GIB },
    stretch: { enabled: false, tiebreaker: null, degraded: false, recovering: false, electionStrategy: 1 },
    ...over,
  } as unknown as CephInventory
}

const CHOICES: SiteChoices = { n1: 'a', n2: 'a', n3: 'b', n4: 'b', n5: 'tie' }
const pair = (from: string, to: string, avgMs: number | null = 0.8, maxMs: number | null = 1.4, lossPct = 0) => ({ from, to, avgMs, maxMs, lossPct })
const READING: StretchReading = {
  defaults: { size: 3, minSize: 2 },
  latency: { pairs: [pair('n1', 'n3'), pair('n2', 'n4', 0.5, 0.9)], error: null },
  tieLatency: { pairs: ['n1', 'n2', 'n3', 'n4'].map(to => pair('n5', to, 1.2, 1.9)), error: null },
  tie: { node: 'n5', guests: [], resources: [], storages: [] },
  links: 2,
}
/** Three hosts on each site, which is what a cluster without a warning has. */
const SIX = { n1: 'a', n2: 'a', n3: 'b', n4: 'b', n6: 'a', n7: 'b', n5: 'tie' } as SiteChoices

function check({ inv = inventory(), crush = crushMap(), choices = CHOICES, reading = READING, nearfull = 0.85 } = {}) {
  const r = stretchReadiness(inv, crush, choices, reading, nearfull)
  const by = Object.fromEntries([...r.required, ...r.before, ...r.recommended, ...r.steps].map(c => [c.id, c]))

  return { ...r, by }
}

const mons = (...hosts: string[]) => ({ list: hosts.map((h, rank) => ({ name: h, host: h, rank, crushLocation: null })) })
const osd = (host: string, over = {}) => ({ id: 9, name: 'osd.9', host, deviceClass: 'ssd', totalBytes: 100 * GIB, ...over })
const pool = (name: string, over = {}) => ({ id: 2, name, size: 3, minSize: 2, type: 'replicated', crushRule: 0, bytesUsed: 0, ...over })

describe('a cluster ready for stretch mode', () => {
  it('has nothing against it, with the four steps left to do by hand', () => {
    const r = check()

    // Two hosts per site are enough for the copies, not to rebuild one of them.
    expect([...r.required, ...r.before, ...r.recommended].filter(c => c.state !== 'ok').map(c => [c.id, c.state, c.text])).toEqual([['hosts', 'warn', 'tight']])
    expect(r.level).toBe('warnings')
    expect(r.by.pgs.values).toEqual({ count: 33 })
    expect(r.steps.map(s => s.id)).toEqual(['crushSites', 'rule', 'monLocations', 'election'])
    expect(r.by.monLocations.values).toEqual({ done: 0, total: 5 })
    // 90 GiB in 3 copies are 120 GiB in 4: 60 on each site, whose OSDs hold 200.
    expect(r.by.room.values.ratio).toBeCloseTo(0.3)
    expect(r.by.latency.values).toEqual({ avg: 0.8, max: 1.4, limit: 5 })
  })

  it('has nothing left to do once every step is done', () => {
    const locations: Record<string, string> = { n1: 'dc-a', n2: 'dc-a', n3: 'dc-b', n4: 'dc-b', n5: 'dc-c' }
    const inv = inventory({
      monitors: { list: Object.entries(locations).map(([n, dc], rank) => ({ name: n, host: n, rank, crushLocation: { datacenter: dc } })) },
      stretch: { enabled: false, electionStrategy: 3 },
    })

    expect(check({ inv, crush: crushMap({ sites: { 'dc-a': ['n1', 'n2'], 'dc-b': ['n3', 'n4'] }, rules: [HOST_RULE, STRETCH_RULE] }) }).steps).toEqual([])
  })
})

describe('what Ceph refuses', () => {
  it.each([
    ['no monitor on a site', { inv: inventory({ monitors: mons('n1', 'n2', 'n5') }) }, 'mons', 'counts'],
    ['no monitor on the tie-breaker', { inv: inventory({ monitors: mons('n1', 'n2', 'n3', 'n4') }) }, 'mons', 'counts'],
    ['a monitor without a place', { choices: { ...CHOICES, n2: null } }, 'mons', 'unplaced'],
    ['two monitors on the tie-breaker', { choices: { ...CHOICES, n4: 'tie' } as SiteChoices }, 'mons', 'counts'],
    ['weights too far apart', { crush: crushMap({ weights: [1, 1, 1, 0.81] }) }, 'weight', 'far'],
    ['a site without an OSD', { crush: crushMap({ weights: [1, 1] }) }, 'weight', 'empty'],
    ['an erasure-coded pool', { inv: inventory({ pools: { list: [pool('ec', { type: 'erasure' })] } }) }, 'replicated', 'erasure'],
    ['a pool of another size', { inv: inventory({ pools: { list: [pool('big', { size: 4 })] } }) }, 'poolSize', 'other'],
    ['a pool of another min_size', { inv: inventory({ pools: { list: [pool('risky', { minSize: 1 })] } }) }, 'poolSize', 'other'],
  ])('%s', (_name, input, id, text) => {
    const r = check(input as Parameters<typeof check>[0])

    expect(r.level).toBe('notReady')
    expect(r.by[id]).toMatchObject({ state: 'fail', text })
  })

  it('accepts a pool of another size that already uses the stretch rule', () => {
    const crush = crushMap({ sites: { 'dc-a': ['n1', 'n2'], 'dc-b': ['n3', 'n4'] }, rules: [HOST_RULE, STRETCH_RULE] })
    const inv = inventory({ pools: { list: [pool('vm', { size: 4, crushRule: 1 })] } })

    expect(check({ inv, crush }).by.poolSize.state).toBe('ok')
  })

  it('compares the weights as Ceph stores them, whatever the order of the sum', () => {
    expect(check({ crush: crushMap({ weights: [0.0098, 0.0195, 0.0195, 0.0098] }) }).by.weight.state).toBe('ok')
  })

  it.each([
    ['20.2.5 on every monitor', ['20.2.5', '20.2.5'], 'ok', 'close'],
    ['the first tolerant version', ['20.2.2', '21.0.0'], 'ok', 'close'],
    ['20.2.1, which wants them equal', ['20.2.1', '20.2.1'], 'fail', 'differs'],
    ['one monitor not upgraded yet', ['20.2.5', '19.2.6'], 'fail', 'differs'],
    ['a version that is not known', ['20.2.5', null], 'unknown', 'version'],
  ])('judges sites whose weights differ a little by the version: %s', (_name, versions, state, text) => {
    const inv = inventory({ monitors: { list: mons('n1', 'n2', 'n3', 'n4', 'n5').list.map((m, i) => ({ ...m, version: versions[Math.min(i, 1)] })) } })

    expect(check({ inv, crush: crushMap({ weights: [1, 1, 1, 0.99998] }) }).by.weight).toMatchObject({ state, text })
  })
})

describe('what must hold before any change', () => {
  const health = (status: string, ...names: string[]) => inventory({ health: { status, checks: names.map(name => ({ name })), numChecks: names.length } })

  it.each([
    ['placement groups being rebuilt', inventory({ pgs: { total: 33, states: [{ state_name: 'active+clean', count: 30 }, { state_name: 'active+undersized+degraded', count: 2 }, { state_name: 'peering', count: 1 }] } }), 'pgs', 'unclean', { count: 3 }],
    ['a cluster in error', health('HEALTH_ERR', 'OSD_FULL'), 'health', 'issues', { status: 'HEALTH_ERR', names: ['OSD_FULL'], count: 1 }],
  ])('%s blocks', (_name, inv, id, text, values) => {
    const r = check({ inv })

    expect(r.level).toBe('notReady')
    expect(r.by[id]).toMatchObject({ state: 'fail', text, values })
  })

  it('takes a health warning for a warning', () => {
    const r = check({ inv: health('HEALTH_WARN', 'MON_DISK_LOW') })

    expect(r.level).toBe('warnings')
    expect(r.by.health).toMatchObject({ state: 'warn', values: { names: ['MON_DISK_LOW'] } })
  })

  it('has nothing to wait for on a cluster without a pool', () => {
    expect(check({ inv: inventory({ pgs: { total: 0, states: [] }, pools: { list: [] } }) }).by.pgs).toMatchObject({ state: 'ok', values: { count: 0 } })
  })

  it('is ready with three hosts per site, and says whether a lost one can be rebuilt within its site', () => {
    const six = (used: number) => {
      const hosts = ['n1', 'n2', 'n3', 'n4', 'n6', 'n7']
      const crush = crushMap({ weights: [1, 1, 1, 1] })

      for (const [i, name] of [[8, 'n6'], [9, 'n7']] as const) crush.buckets.push({ id: i, name: `osd.${i}`, type: 'osd', children: [], weight: 1 }, { id: -60 - i, name, type: 'host', children: [i] })

      return check({
        crush, choices: SIX,
        inv: inventory({ pveNodes: [...hosts, 'n5'], osds: { list: hosts.map((h, id) => osd(h, { id })) }, capacity: { rawUsedBytes: used * GIB }, pools: { list: [pool('vm', { bytesUsed: used * GIB })] } }),
        reading: { ...READING, latency: { pairs: [pair('n1', 'n3'), pair('n2', 'n4'), pair('n6', 'n7')], error: null }, tieLatency: { pairs: ['n1', 'n2', 'n3', 'n4', 'n6', 'n7'].map(to => pair('n5', to)), error: null } },
      })
    }
    // 90 GiB in 3 copies are 60 on each site: 300 GiB there, 200 without one host.
    expect([six(90).level, six(90).by.hosts.state]).toEqual(['ready', 'ok'])
    expect(six(90).by.rebuild.values.ratio).toBeCloseTo(0.3)
    // 270 are 180 on each site: they fit in 300, not in 200.
    expect([six(270).by.room.state, six(270).by.rebuild.state, six(270).level]).toEqual(['ok', 'fail', 'warnings'])
    expect(check().by.rebuild).toBeUndefined()
  })
})

describe('the tie-breaker and Corosync', () => {
  const tied = (over: Partial<NonNullable<StretchReading['tie']>>) => ({ reading: { ...READING, tie: { ...READING.tie!, ...over } } })

  it.each([
    ['a guest on it', tied({ guests: ['vm1'], storages: ['local'] }), 'tieGuests', 'fail', 'running'],
    ['an HA resource that may start there', tied({ resources: ['vm:100'], storages: null }), 'tieGuests', 'fail', 'resources'],
    ['a storage for guests', tied({ storages: ['local'] }), 'tieGuests', 'fail', 'storages'],
    ['rules that could not be read', tied({ resources: null }), 'tieGuests', 'unknown', 'unread'],
    ['a slow tie-breaker', { reading: { ...READING, tieLatency: { pairs: [pair('n5', 'n1', 12, 14)], error: null } } }, 'tieLatency', 'fail', 'figures'],
    ['a site it was not measured to', { reading: { ...READING, tieLatency: { pairs: [pair('n5', 'n1'), pair('n5', 'n2')], error: null } } }, 'tieLatency', 'unknown', 'partial'],
    ['a tie-breaker that is offline', { reading: { ...READING, tieLatency: { pairs: [], error: 'no-address' as const } } }, 'tieLatency', 'unknown', 'no-address'],
    ['a tie-breaker chosen since', { reading: { ...READING, tie: null, tieLatency: null } }, 'tieLatency', 'unknown', 'moved'],
    ['a single link', { reading: { ...READING, links: 1 } }, 'links', 'fail', 'count'],
    ['links that could not be read', { reading: { ...READING, links: null } }, 'links', 'unknown', 'unread'],
  ])('%s', (_name, input, id, state, text) => {
    const r = check(input as Parameters<typeof check>[0])

    expect(r.by[id]).toMatchObject({ state, text })
    expect(r.level).toBe(state === 'fail' ? 'warnings' : 'unknown')
  })

  it('forgets what was read about another tie-breaker', () => {
    const r = check({ choices: { ...CHOICES, n5: 'a', n1: 'tie' } })

    expect([r.by.tieLatency.text, r.by.tieGuests.text]).toEqual(['moved', 'moved'])
  })

  it('says nothing of a tie-breaker that was not chosen: the monitors are refused already', () => {
    const r = check({ choices: { ...CHOICES, n5: null } })

    expect([r.by.tieLatency, r.by.tieGuests, r.by.mons.state]).toEqual([undefined, undefined, 'fail'])
  })

  it('names the class rules of the pools', () => {
    const inv = inventory({ pools: { list: [pool('fast', { crushRule: 2 })] } })

    expect(check({ inv, crush: crushMap({ rules: [HOST_RULE, CLASSED] }) }).by.ruleClass).toMatchObject({ state: 'fail', values: { names: ['classed_rule'] } })
  })
})

describe('what the Proxmox VE guide asks for', () => {
  const latency = (...pairs: StretchReading['latency']['pairs']): StretchReading => ({ ...READING, latency: { pairs, error: null } })

  it.each([
    ['a slow link', { reading: latency(pair('n1', 'n3', 7, 9)) }, 'latency', 'figures'],
    ['a lossy link', { reading: latency(pair('n1', 'n3', 1, 2, 10)) }, 'latency', 'loss'],
    ['a different number of nodes', { inv: inventory({ pveNodes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'] }), choices: { ...CHOICES, n6: 'b' } as SiteChoices, reading: { ...latency(pair('n1', 'n3'), pair('n2', 'n4'), pair('n2', 'n6')), tieLatency: { pairs: ['n1', 'n2', 'n3', 'n4', 'n6'].map(to => pair('n5', to)), error: null } } }, 'nodes', 'counts'],
    ['a node without a place', { inv: inventory({ pveNodes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'] }) }, 'nodes', 'unplaced'],
    ['one monitor per site', { inv: inventory({ monitors: mons('n1', 'n3', 'n5') }) }, 'monsPerSite', 'counts'],
    ['an OSD on the tie-breaker', { inv: inventory({ osds: { list: [...inventory().osds.list, osd('n5')] } }) }, 'osdsOutside', 'outside'],
    ['a hard disk', { inv: inventory({ osds: { list: [...inventory().osds.list, osd('n1', { deviceClass: 'hdd' })] } }) }, 'flash', 'hdd'],
    ['managers on one site', { inv: inventory({ managers: { active: { host: 'n1' }, standbys: [{ host: 'n2' }] } }) }, 'managers', 'missing'],
    ['managers on no site', { inv: inventory({ managers: { active: { host: 'n5' }, standbys: [] } }) }, 'managers', 'neither'],
    ['no room for 4 copies', { inv: inventory({ capacity: { rawUsedBytes: 330 * GIB }, pools: { list: [pool('vm', { bytesUsed: 330 * GIB })] } }) }, 'room', 'after'],
  ])('%s is a warning', (_name, input, id, text) => {
    const r = check(input as Parameters<typeof check>[0])

    expect(r.level).toBe('warnings')
    expect(r.by[id]).toMatchObject({ state: 'fail', text })
  })
})

describe('what could not be read never passes', () => {
  it.each([
    ['pools', { inv: inventory({ unread: ['pools'], pools: { list: [] } }) }, ['replicated', 'poolSize', 'ruleClass', 'room']],
    ['OSDs', { inv: inventory({ unread: ['osds'], osds: { list: [] } }) }, ['osdsOutside', 'flash', 'room']],
    ['monitors', { inv: inventory({ monitors: { list: [] } }) }, ['mons', 'monsPerSite', 'monLocations']],
    ['placement groups', { inv: inventory({ pgs: { total: 0, states: [] } }) }, ['pgs']],
    ['the health', { inv: inventory({ health: undefined }) }, ['health']],
    ['managers', { inv: inventory({ managers: { active: null, standbys: [] } }) }, ['managers']],
    ['the default size', { reading: { ...READING, defaults: null } }, ['poolSize']],
    ['the latency', { reading: { ...READING, latency: { pairs: [], error: 'ssh-disabled' as const } } }, ['latency']],
    ['a silent peer', { reading: { ...READING, latency: { pairs: [pair('n1', 'n3'), pair('n1', 'n4', null, null, 100)], error: null } } }, ['latency']],
    ['silence', { reading: { ...READING, latency: { pairs: [pair('n1', 'n3', null, null, 100)], error: null } } }, ['latency']],
    ['a latency measured for another choice', { choices: { ...CHOICES, n2: 'b', n4: 'a' } as SiteChoices, reading: { ...READING, latency: { pairs: [pair('n1', 'n4')], error: null } } }, ['latency']],
    ['a disk without a class', { inv: inventory({ osds: { list: [...inventory().osds.list, osd('n1', { deviceClass: 'unknown' })] } }) }, ['flash']],
    ['a disk of a class of its own', { inv: inventory({ osds: { list: [...inventory().osds.list, osd('n1', { deviceClass: 'archive' })] } }) }, ['flash']],
    ['a node the measure did not reach', { reading: { ...READING, latency: { pairs: [pair('n1', 'n3'), pair('n1', 'n4')], error: null } } }, ['latency']],
    ['monitors that never joined', { inv: inventory({ monitors: { list: [{ name: 'n1', host: 'n1', crushLocation: null }] } }) }, ['mons', 'monsPerSite', 'monLocations']],
  ])('%s', (_name, input, ids) => {
    const r = check(input as Parameters<typeof check>[0])

    expect(r.level).toBe('unknown')
    expect(ids.map(id => r.by[id].state)).toEqual(ids.map(() => 'unknown'))
  })

  it('says so for the weights and the election strategy', () => {
    const crush = crushMap()

    crush.buckets.forEach(b => { delete b.weight })
    const r = check({ crush, inv: inventory({ stretch: { enabled: false } }) })

    expect(r.level).toBe('unknown')
    expect(r.by.weight.state).toBe('unknown')
    expect(r.by.election.state).toBe('unknown')
  })

  it('names the nodes without a figure, and asks no more than three of a large site', () => {
    const nodes = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'b4']
    const choices = Object.fromEntries(nodes.map(n => [n, n[0]])) as SiteChoices
    const latencyOf = (from: string[]) => check({ inv: inventory({ pveNodes: nodes }), choices, reading: { ...READING, latency: { pairs: from.flatMap(f => ['b1', 'b2', 'b3'].map(t => pair(f, t))), error: null } } }).by.latency

    expect(latencyOf(['a1', 'a2', 'a3']).state).toBe('ok')
    expect(latencyOf(['a1', 'a2'])).toMatchObject({ state: 'unknown', text: 'partial', values: { avg: 0.8, names: ['a3', 'a4'] } })
  })

  it('keeps a latency measured in the other direction', () => {
    expect(check({ choices: { n1: 'b', n2: 'b', n3: 'a', n4: 'a', n5: 'tie' } }).by.latency.state).toBe('ok')
  })
})

describe('steps left to do by hand', () => {
  const SITES = { 'dc-a': ['n1', 'n2'], 'dc-b': ['n3', 'n4'] }

  it('refuses a third bucket of the type of the sites, as Ceph does', () => {
    const r = check({ crush: crushMap({ sites: { ...SITES, 'dc-c': [] } }) })

    expect(r.level).toBe('notReady')
    expect(r.required.find(c => c.id === 'crushSites')).toMatchObject({ state: 'fail', text: 'extra', values: { type: 'datacenter', count: 3 } })
    expect(r.steps.map(s => s.id)).toEqual(['rule', 'monLocations', 'election'])
  })

  describe('with sites already declared and pools of 4 copies on the stretch rule', () => {
    const locations: Record<string, string> = { n1: 'dc-a', n2: 'dc-a', n3: 'dc-b', n4: 'dc-b', n5: 'dc-c' }
    const located = { list: Object.entries(locations).map(([n, dc], rank) => ({ name: n, host: n, rank, crushLocation: { datacenter: dc } })) }
    const prepared = (rule: number, over = {}) => inventory({ monitors: located, pools: { list: [pool('vm', { size: 4, crushRule: rule })] }, stretch: { enabled: false, electionStrategy: 3 }, ...over })

    it('does not blame the pools for a third bucket', () => {
      const r = check({ inv: prepared(1), crush: crushMap({ sites: { ...SITES, 'dc-c': [] }, rules: [HOST_RULE, STRETCH_RULE] }) })

      expect(r.required.filter(c => c.state === 'fail').map(c => c.id)).toEqual(['crushSites'])
      expect(r.steps).toEqual([])
    })

    it('reads the sites from the CRUSH map when PVE refuses the OSD list', () => {
      const r = check({ inv: prepared(1, { unread: ['osds'], osds: { list: [] } }), crush: crushMap({ sites: SITES, rules: [HOST_RULE, STRETCH_RULE] }) })

      expect([r.level, r.by.poolSize.state, r.steps]).toEqual(['unknown', 'ok', []])
    })

    it('takes the stretch rule the pools use when there are two', () => {
      const other = RULE(4, 'stretch_rule_2', 'take default; choose firstn 0 type datacenter; chooseleaf firstn 2 type host; emit')

      expect(check({ inv: prepared(4), crush: crushMap({ sites: SITES, rules: [HOST_RULE, STRETCH_RULE, other] }) }).by.poolSize.state).toBe('ok')
    })

    it('takes the type of site the rule and the monitors use, not the widest one', () => {
      const crush = crushMap({ sites: SITES, rules: [HOST_RULE, STRETCH_RULE] })
      const id = (name: string) => crush.buckets.find(b => b.name === name)!.id

      crush.types.push('region')
      crush.buckets.push({ id: -90, name: 'r1', type: 'region', children: [id('dc-a')] }, { id: -91, name: 'r2', type: 'region', children: [id('dc-b')] }, { id: -92, name: 'r3', type: 'region', children: [] })
      const r = check({ inv: prepared(1), crush })

      expect([r.level, r.steps]).toEqual(['warnings', []])
    })
  })

  it('refuses a site with its OSDs on one host, and says nothing of the room: two copies would not fit', () => {
    const inv = inventory({ osds: { list: [osd('n1', { id: 0 }), osd('n3', { id: 2 })] } })
    const crush = crushMap({ weights: [1] })

    crush.buckets.push({ id: 7, name: 'osd.7', type: 'osd', children: [], weight: 1 }, { id: -70, name: 'n3', type: 'host', children: [7] })
    const r = check({ inv, crush })

    expect(r.level).toBe('notReady')
    expect(r.by.hosts).toMatchObject({ state: 'fail', text: 'few', values: { a: 1, b: 1 } })
    expect(r.by.room).toBeUndefined()
  })

  it('does not take the sites of the CRUSH map for the chosen ones', () => {
    expect(check({ crush: crushMap({ sites: { 'dc-a': ['n1', 'n3'], 'dc-b': ['n2', 'n4'] }, rules: [STRETCH_RULE] }) }).steps.map(s => s.id)).toEqual(['crushSites', 'rule', 'monLocations', 'election'])
  })

  it('warns about a rule bound to a device class when it is the only candidate, and still asks for one', () => {
    const r = check({ crush: crushMap({ sites: SITES, rules: [HOST_RULE, CLASSED] }) })

    expect(r.by.rule).toMatchObject({ state: 'fail', text: 'todo' })
    expect(r.by.ruleClass).toMatchObject({ state: 'fail', text: 'classed', values: { names: ['classed_rule'], count: 1 } })
    expect(check({ crush: crushMap({ sites: SITES, rules: [HOST_RULE, STRETCH_RULE, CLASSED] }) }).by.ruleClass.state).toBe('ok')
  })

  it('does not take a rule by host for a stretch rule, even where it puts two copies on each site', () => {
    expect(check({ crush: crushMap({ sites: SITES }) }).by.rule).toMatchObject({ state: 'fail', text: 'todo' })
  })

  it('knows the rule of the Ceph documentation, which takes each site in turn', () => {
    const inTurn = RULE(3, 'in_turn', 'take dc-a; chooseleaf firstn 2 type host; emit; take dc-b; chooseleaf firstn 2 type host; emit')

    expect(check({ crush: crushMap({ sites: SITES, rules: [HOST_RULE, inTurn] }) }).by.rule).toBeUndefined()
  })

  it('counts a monitor located on the wrong site as left to do', () => {
    const at = { n1: 'dc-a', n2: 'dc-b', n3: 'dc-b', n4: 'dc-b', n5: 'dc-b' }
    const inv = inventory({ monitors: { list: Object.entries(at).map(([n, dc], rank) => ({ name: n, host: n, rank, crushLocation: { datacenter: dc } })) } })

    expect(check({ inv, crush: crushMap({ sites: SITES }) }).by.monLocations.values).toEqual({ done: 3, total: 5 })
  })
})

describe('places of the nodes', () => {
  it('guesses nothing on a cluster that declares nothing', () => {
    expect(declaredSites(inventory(), crushMap())).toEqual({ n1: null, n2: null, n3: null, n4: null, n5: null })
  })

  it('reads the CRUSH map, then the location of the monitors', () => {
    const inv = inventory({ monitors: { list: [{ name: 'n5', host: 'n5', crushLocation: { room: 'r3' } }, { name: 'n1', host: 'n1', crushLocation: null }] } })

    expect(declaredSites(inv, crushMap({ type: 'room', sites: { r1: ['n1', 'n2'], r2: ['n3', 'n4'] } }))).toEqual(CHOICES)
  })

  it('places a node without an OSD on the site of its monitor', () => {
    const inv = inventory({ pveNodes: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'], monitors: { list: [{ name: 'n5', host: 'n5', crushLocation: { room: 'r1' } }, { name: 'n6', host: 'n6', crushLocation: { room: 'r2' } }] } })

    expect(declaredSites(inv, crushMap({ type: 'room', sites: { r1: ['n1', 'n2'], r2: ['n3', 'n4'] } }))).toMatchObject({ n5: 'a', n6: 'b' })
  })

  it('leaves three sites alone: there is no tie-breaker to choose', () => {
    expect(sitesChosen(declaredSites(inventory(), crushMap({ sites: { a: ['n1'], b: ['n2'], c: ['n3', 'n4'] } })))).toBe(false)
  })

  it('lists the nodes with their OSDs, and a CRUSH host that is no node', () => {
    expect(stretchNodes(inventory({ pveNodes: ['n1', 'n5'], osds: { list: [osd('n1'), osd('old')] } }))).toEqual([{ node: 'n1', osds: 1 }, { node: 'n5', osds: 0 }, { node: 'old', osds: 1 }])
  })

  it('needs a node on both sites', () => {
    expect([CHOICES, { n1: 'a', n5: 'tie' } as SiteChoices, {}].map(sitesChosen)).toEqual([true, false, false])
  })
})
