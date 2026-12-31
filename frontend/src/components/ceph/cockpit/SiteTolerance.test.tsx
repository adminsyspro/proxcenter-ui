import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import type { ReactNode } from 'react'

import en from '@/messages/en.json'
import { parseCrushMap } from '@/lib/ceph/crushRules'
import type { CephInventory, CephLive } from '@/lib/ceph/types'

import type { CockpitTabProps } from './CephCockpit'
import CrushRules from './CrushRules'
import HostMap from './HostMap'
import { useSiteTolerance } from './hooks/useSiteTolerance'
import ServicesTab from './ServicesTab'
import SiteToleranceStrip from './SiteToleranceStrip'

let crushState: { crush: ReturnType<typeof parseCrushMap> | null; loading: boolean; error: Error | null } = { crush: null, loading: false, error: null }
const crushCalls: [string, boolean][] = []

vi.mock('./hooks/useCephCrush', () => ({
  useCephCrush: (conn: string, active: boolean) => {
    crushCalls.push([conn, active])

    return active ? crushState : { crush: null, loading: false, error: null }
  },
}))
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => ({ hasPermission: () => true }) }))
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }) }))

const RATIOS = { nearfull: 0.85, full: 0.95 }
const theme = createTheme()

interface Options {
  /** Hosts per site, one OSD each. */
  sites?: Record<string, string[]>
  downHosts?: string[]
  /** Hosts whose OSDs are stopped while the node runs. */
  stoppedOsds?: string[]
  monsOut?: string[]
  stretch?: Partial<NonNullable<CephInventory['stretch']>> & { on?: boolean }
  corosync?: CephInventory['corosync']
  ha?: CephInventory['ha']
  minSize?: number
  flat?: boolean
}

const AZ = { 'az-a': ['n1'], 'az-b': ['n2'], 'az-c': ['n3'] }
const TWO = { 'room-a': ['n1', 'n2'], 'room-b': ['n3', 'n4'] }

/** The decompiled map and the inventory of one cluster. */
function cluster({ sites = AZ, downHosts = [], stoppedOsds = [], monsOut = [], stretch = {}, corosync, ha, minSize = 2, flat = false }: Options = {}) {
  const hosts = Object.values(sites).flat()
  const type = stretch.on ? 'room' : 'datacenter'
  const text = [
    ...['osd', 'host', 'rack', 'room', 'datacenter', 'zone', 'region', 'root'].map((t, i) => `type ${i} ${t}`),
    ...hosts.map((_, i) => `device ${i} osd.${i} class ssd`),
    ...hosts.flatMap((h, i) => [`host ${h} {`, `id -${10 + i}`, `item osd.${i} weight 1`, '}']),
    ...Object.entries(sites).flatMap(([s, hs], i) => [`${type} ${s} {`, `id -${50 + i}`, ...hs.map(h => `item ${h} weight 1`), '}']),
    'root default {', 'id -1', ...Object.keys(sites).map(s => `item ${s} weight 1`), '}',
    'rule by_site {', 'id 1', 'type replicated', 'step take default',
    ...(stretch.on ? ['step choose firstn 0 type room', 'step chooseleaf firstn 2 type host'] : ['step chooseleaf firstn 0 type datacenter']), 'step emit', '}',
  ].join('\n')
  const monHosts = [...(stretch.on ? hosts : hosts.slice(0, 3)), ...(stretch.on ? ['witness'] : [])]
  const siteOf = (h: string) => Object.entries(sites).find(([, hs]) => hs.includes(h))?.[0] ?? 'room-c'
  const list = hosts.map((host, id) => ({
    id, name: `osd.${id}`, host, status: '', up: !downHosts.includes(host) && !stoppedOsds.includes(host), in: true, deviceClass: 'ssd', totalBytes: 0, usedBytes: 0, availBytes: 0, usedPct: 60,
    commitLatencyMs: 1, applyLatencyMs: 1, version: null,
  }))
  const mons = monHosts.map((name, rank) => ({
    name, host: name, addr: '', rank, inQuorum: !downHosts.includes(name) && !monsOut.includes(name), leader: rank === 0, storeStats: null,
    crushLocation: stretch.on ? { room: siteOf(name) } : null,
  }))
  const all = [...new Set([...hosts, ...monHosts])]
  const inventory = {
    pveNodes: all, pveNodeStatus: Object.fromEntries(all.map(n => [n, downHosts.includes(n) ? 'offline' : 'online'])),
    pgs: { total: 1, states: [] },
    osds: { total: list.length, up: 0, in: 0, down: 0, out: 0, list },
    monitors: { total: mons.length, inQuorum: mons.filter(m => m.inQuorum).length, quorumNames: [], list: mons },
    managers: { active: null, standbys: [] }, mds: { total: 0, list: [] },
    pools: { total: 1, list: [{ id: 1, name: 'vm', size: stretch.on ? 4 : 3, minSize, crushRule: 1 }] },
    crushTree: [{ id: -1, name: 'default', type: 'root', children: flat
      ? list.map(o => ({ id: -10 - o.id, name: o.host, type: 'host', children: [{ id: o.id, name: o.name, type: 'osd' }] }))
      : Object.entries(sites).map(([s, hs], i) => ({ id: -50 - i, name: s, type, children: hs.map(h => ({ id: -10 - hosts.indexOf(h), name: h, type: 'host', children: [{ id: hosts.indexOf(h), name: '', type: 'osd' }] })) })) }],
    stretch: { enabled: stretch.on === true, tiebreaker: stretch.on ? 'witness' : null, degraded: stretch.degraded ?? false, recovering: stretch.recovering ?? false },
    corosync: corosync === undefined ? { nodes: all.map(name => ({ name, votes: 1, online: !downHosts.includes(name) })), qdevice: false } : corosync,
    ha,
  } as unknown as CephInventory

  return { inventory, crush: parseCrushMap(text) }
}

const wrap = (node: ReactNode) => render(
  <NextIntlClientProvider locale='en' messages={en as Record<string, unknown>}>
    <ThemeProvider theme={theme}>{node}</ThemeProvider>
  </NextIntlClientProvider>,
)

const stateOf = (inventory: CephInventory, live: CephLive | null = null) => renderHook(() => useSiteTolerance('c1', inventory, live)).result.current

function strip(options: Options = {}, live: CephLive | null = null) {
  const { inventory, crush } = cluster(options)

  crushState = { crush, loading: false, error: null }
  wrap(<SiteToleranceStrip inventory={inventory} state={stateOf(inventory, live)} />)

  return screen.getByTestId('site-tolerance')
}

const fact = (id: string) => screen.getByTestId(`site-fact-${id}`)

beforeEach(() => {
  crushCalls.length = 0
  crushState = { crush: null, loading: false, error: null }
})
afterEach(cleanup)

describe('useSiteTolerance', () => {
  it('never asks for the CRUSH map of a cluster without sites', () => {
    const { inventory } = cluster({ flat: true })

    expect(stateOf(inventory)).toEqual({ layout: null, verdict: null, loading: false, failed: false })
    expect(crushCalls.every(([, active]) => !active)).toBe(true)
  })

  it('takes the degraded objects of the Live read, else those of the inventory', () => {
    const { inventory, crush } = cluster()

    crushState = { crush, loading: false, error: null }
    expect(stateOf(inventory).verdict?.level).toBe('ok')
    expect(stateOf(inventory, { recovery: { degraded: 3 }, pg: { byState: [] } } as unknown as CephLive).verdict?.level).toBe('rebuilding')
    inventory.pgs.states = [{ state_name: 'active+undersized+degraded', count: 2 }]
    expect(stateOf(inventory).verdict?.level).toBe('rebuilding')
  })
})

const GiB = 1024 ** 3
const haOf = (free: number[], guests: [string, string, number][], unmanaged = 0): CephInventory['ha'] => ({
  nodes: free.map((f, i) => ({ name: `n${i + 1}`, free: f * GiB })),
  guests: guests.map(([label, node, mem], i) => ({ id: `vm:${100 + i}`, label, node, mem: mem * GiB })),
  together: [], apart: [], unmanaged,
})

describe('the HA memory of the strip', () => {
  const details = () => {
    fireEvent.click(within(fact('ha')).getByRole('button'))

    return screen.getByRole('dialog', { name: 'If a site goes down, do its HA guests fit elsewhere?' })
  }

  it('says that the HA guests have room, and counts site by site', () => {
    const el = strip({ ha: haOf([64, 64, 64], [['web', 'n1', 16], ['db', 'n2', 32]], 7) })

    expect(el).toHaveAttribute('data-level', 'ok')
    expect(el).toHaveTextContent('the HA guests have room to start again')
    expect(fact('ha')).toHaveTextContent('enough')
    const box = details()

    expect(within(box).getByTestId('ha-loss-az-a')).toHaveTextContent('az-a116 GiB128 GiBfits')
    expect(box).toHaveTextContent('7 running guests are not managed by HA')
    expect(box).not.toHaveTextContent('none of these sites')
  })

  it('turns orange when the other sites lack memory, though the data is protected', () => {
    const el = strip({ ha: haOf([64, 10, 10], [['web', 'n1', 16], ['db', 'n1', 32]]) })

    expect(el).toHaveAttribute('data-level', 'noMemory')
    expect(el).toHaveTextContent('Data protected, but some HA guests would not start again')
    expect(el).not.toHaveTextContent('Without az-a')
    expect(fact('pools')).toHaveTextContent('1 of 1 protected')
    expect(fact('ha')).toHaveTextContent('28 GiB short')
  })

  it('names the guest that fits on no node', () => {
    strip({ ha: haOf([64, 40, 40], [['erp-db', 'n1', 64]]) })

    expect(fact('ha')).toHaveTextContent('erp-db does not fit')
  })

  it('blames the rule, not the memory, for a guest that has nowhere to go', () => {
    const ha = haOf([64, 64, 64], [['web', 'n1', 16]])!

    ha.guests[0].on = ['n1']
    strip({ ha })

    expect(fact('ha')).toHaveTextContent('web blocked by a rule')
  })

  it('stays green without HA, and says that nothing would start again', () => {
    const el = strip({ ha: haOf([64, 64, 64], [], 3) })

    expect(el).toHaveAttribute('data-level', 'ok')
    expect(el).toHaveTextContent('No guest is managed by HA')
    expect(fact('ha')).toHaveTextContent('no HA guest')
  })

  it('does not take a failed read for enough memory', () => {
    const el = strip({ ha: null })

    expect(el).toHaveAttribute('data-level', 'ok')
    expect(el).not.toHaveTextContent('HA guests')
    expect(fact('ha')).toHaveAttribute('data-state', 'unknown')
    expect(details()).toHaveTextContent('could not be read')
  })

  it('does not call a site down while one of its nodes runs, and keeps its HA memory', () => {
    const el = strip({ sites: { ...TWO, 'room-c': ['n5', 'n6'] }, downHosts: ['n1'], stoppedOsds: ['n2'], ha: haOf([0, 64, 64], [['web', 'n2', 16]]) })

    expect(el).toHaveTextContent('Every OSD of room-a is down, but 1 of its 2 nodes still runs')
    expect(el).not.toHaveTextContent('room-a is down: guests')
    expect(fact('ha')).toHaveTextContent('enough')
  })

  it('leaves the memory out once a site is down', () => {
    strip({ downHosts: ['n1'], ha: haOf([0, 1, 1], [['web', 'n2', 16]]) })
    expect(screen.queryByTestId('site-fact-ha')).toBeNull()
  })
})

describe('SiteToleranceStrip', () => {
  it('is green on a healthy cluster over three sites, with its figures', () => {
    const el = strip()

    expect(el).toHaveAttribute('data-level', 'ok')
    expect(el).toHaveTextContent('Can lose a site')
    expect(el).toHaveTextContent('Losing only the link between sites is not covered.')
    expect(fact('pools')).toHaveTextContent('1 of 1 protected')
    expect(fact('mons')).toHaveTextContent('3/3')
    expect(fact('corosync')).toHaveTextContent('3/3 votes')
    expect(screen.queryByTestId('site-fact-stretch')).toBeNull()
  })

  it('names the site that is down', () => {
    const el = strip({ downHosts: ['n3'] })

    expect(el).toHaveAttribute('data-level', 'lost')
    expect(el).toHaveTextContent('Cannot lose another site')
    expect(el).toHaveTextContent('az-c is down')
    expect(fact('pools')).toHaveTextContent('0 of 1 protected')
  })

  it('says with a site down whether Corosync still has a vote to spare', () => {
    const votes = (total: number) => ({ nodes: Array.from({ length: total }, (_, i) => ({ name: `n${i + 1}`, votes: 1, online: i !== 2 })), qdevice: false })

    expect(strip({ downHosts: ['n3'], corosync: votes(3) })).toHaveTextContent('Corosync has no vote to spare')
    cleanup()
    expect(strip({ downHosts: ['n3'], corosync: votes(5) })).not.toHaveTextContent('Corosync has no vote')
    cleanup()
    expect(strip({ downHosts: ['n3'], corosync: null })).not.toHaveTextContent('Corosync has no vote')
  })

  it('names the pool that would stop', () => {
    const el = strip({ minSize: 3 })

    expect(el).toHaveAttribute('data-level', 'notGuaranteed')
    expect(el).toHaveTextContent('Without az-a, pool vm could stop')
  })

  it('shows the state of the stretch mode', () => {
    expect(strip({ sites: TWO, stretch: { on: true } })).toHaveAttribute('data-level', 'ok')
    expect(fact('stretch')).toHaveTextContent('healthy')
    cleanup()
    expect(strip({ sites: TWO, stretch: { on: true, recovering: true } })).toHaveAttribute('data-level', 'rebuilding')
    expect(fact('stretch')).toHaveTextContent('recovering')
    expect(fact('pools')).toHaveAttribute('data-state', 'fail')
    expect(fact('pools')).toHaveTextContent('copies missing')
  })

  it('says what is missing instead of a green verdict', () => {
    expect(strip({ corosync: null })).toHaveTextContent('The Corosync votes could not be read.')
    cleanup()
    const el = strip({ corosync: { nodes: [{ name: 'n1', votes: 1, online: true }], qdevice: true } })

    expect(el).toHaveAttribute('data-level', 'unknown')
    expect(el).toHaveTextContent('QDevice')
  })

  it('leaves the unread pools out of the protected ones, and names the reads that failed', () => {
    const { inventory, crush } = cluster({ sites: TWO, stretch: { on: true } })

    crushState = { crush, loading: false, error: null }
    inventory.pools.list.push({ ...inventory.pools.list[0], name: 'odd', crushRule: 99 })
    wrap(<SiteToleranceStrip inventory={inventory} state={stateOf(inventory)} />)
    expect(fact('pools')).toHaveTextContent('1 of 2 protected')
    expect(screen.getByTestId('site-tolerance')).toHaveTextContent('Where the copies of odd go is not known.')
    cleanup()
    const unread = { ...inventory, unread: ['pools' as const], pools: { ...inventory.pools, list: [] } }

    wrap(<SiteToleranceStrip inventory={unread} state={stateOf(unread)} />)
    expect(screen.getByTestId('site-tolerance')).toHaveAttribute('data-level', 'unknown')
    expect(screen.getByTestId('site-tolerance')).toHaveTextContent('The pools could not be read.')
  })

  it('withdraws the verdict when the CRUSH map can no longer be read', () => {
    const { inventory, crush } = cluster()

    crushState = { crush, loading: false, error: new Error('x') }
    const state = stateOf(inventory)

    expect(state.layout?.sites).toHaveLength(3)
    expect(state).toMatchObject({ verdict: null, failed: true })
  })

  it('stays out of the way until the map shows sites, unless the cluster is in stretch mode', () => {
    const { inventory } = cluster()

    expect(stateOf(inventory)).toMatchObject({ loading: false, failed: false })
    crushState = { crush: null, loading: false, error: new Error('x') }
    expect(stateOf(inventory)).toMatchObject({ loading: false, failed: false })
  })

  it('waits for the CRUSH map, and says when it cannot be read', () => {
    const { inventory } = cluster({ sites: TWO, stretch: { on: true } })

    wrap(<SiteToleranceStrip inventory={inventory} state={stateOf(inventory)} />)
    expect(screen.getByTestId('site-tolerance-loading')).toBeInTheDocument()
    cleanup()
    crushState = { crush: null, loading: false, error: new Error('x') }
    wrap(<SiteToleranceStrip inventory={inventory} state={stateOf(inventory)} />)
    expect(screen.getByTestId('site-tolerance')).toHaveTextContent('The CRUSH map could not be read.')
  })

  it('draws nothing on a cluster without sites', () => {
    const { inventory } = cluster({ flat: true })

    wrap(<SiteToleranceStrip inventory={inventory} state={stateOf(inventory)} />)
    expect(screen.queryByTestId('site-tolerance')).toBeNull()
  })
})

describe('HostMap by site', () => {
  function map(options: Options, view: 'compact' | 'dense' = 'compact') {
    const { inventory, crush } = cluster(options)

    crushState = { crush, loading: false, error: null }
    wrap(<HostMap inventory={inventory} ratios={RATIOS} onOpenOsd={vi.fn()} view={view} sites={stateOf(inventory).layout} />)
  }

  it('puts the sites side by side when each has one host', () => {
    map({})
    expect(screen.getByTestId('site-map')).toHaveAttribute('data-columns', 'true')
    expect(screen.getAllByTestId('site-header').map(h => h.getAttribute('data-site'))).toEqual(['az-a', 'az-b', 'az-c'])
    expect(screen.getAllByTestId('site-header')[0]).toHaveTextContent('az-adatacenter1/1 OSDs · 1/1 mon · 60%')
    expect(screen.queryByTestId('site-tiebreaker')).toBeNull()
  })

  it('stacks the sites of a stretch cluster and ends with the tie-breaker', () => {
    map({ sites: TWO, stretch: { on: true }, downHosts: ['n3', 'n4'] })
    expect(screen.getByTestId('site-map')).toHaveAttribute('data-columns', 'false')
    expect(screen.getAllByTestId('host-card')).toHaveLength(4)
    const [, down] = screen.getAllByTestId('site-header')

    expect(down).toHaveAttribute('data-lost', 'true')
    expect(down).toHaveTextContent('down0/2 OSDs · 0/2 mon')
    const row = screen.getByTestId('site-tiebreaker')

    expect(row).toHaveTextContent('Tie-breakerroom-c')
    expect(row).toHaveAttribute('data-quorum', 'true')
  })

  it('reports a tie-breaker out of quorum', () => {
    map({ sites: TWO, stretch: { on: true }, monsOut: ['witness'] })
    expect(screen.getByTestId('site-tiebreaker')).toHaveTextContent('out of quorum')
  })

  it('groups the dense view too, with one legend', () => {
    map({}, 'dense')
    expect(screen.getAllByTestId('host-map-legend')).toHaveLength(1)
    expect(screen.getAllByTestId('site-header')).toHaveLength(3)
    expect(screen.getAllByTestId('osd-cell')).toHaveLength(3)
  })
})

describe('Services and CRUSH tabs', () => {
  it('shows the site of the monitors and the tie-breaker', () => {
    const { inventory, crush } = cluster({ sites: TWO, stretch: { on: true } })

    crushState = { crush, loading: false, error: null }
    const props = { conn: 'c1', live: { live: null }, inventory: { inventory, reload: vi.fn() }, url: { item: null, set: vi.fn() } } as unknown as CockpitTabProps

    wrap(<ServicesTab {...props} />)
    const rows = screen.getAllByTestId('service-row')

    expect(rows.map(r => within(r).getByTestId('service-site').textContent)).toEqual(['room-a', 'room-a', 'room-b', 'room-b', 'room-c'])
    expect(rows.filter(r => r.textContent?.includes('Tie-breaker')).map(r => r.getAttribute('data-service'))).toEqual(['mon.witness'])
  })

  it('takes the sites already down into account in the tolerance of a pool', () => {
    const { inventory, crush } = cluster()
    const rules = (up: number[]) => {
      wrap(<CrushRules rules={crush.rules} buckets={crush.buckets} pools={inventory.pools.list} upOsds={new Set(up)} onPool={vi.fn()} />)

      return screen.getByTestId('crush-tolerance')
    }

    expect(rules([0, 1, 2])).toHaveTextContent('survives the loss of 1 datacenter')
    cleanup()
    const el = rules([0, 1])

    expect(el).toHaveAttribute('data-level', 'blocks')
    expect(el).toHaveTextContent('1 datacenter already down: cannot lose another one.')
  })
})
