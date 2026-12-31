import type { LatencyPair, StretchReading } from '@/lib/ceph/stretchReadiness'
import { clusterNetworks, type CephNetworks } from '@/lib/ceph/serverNetworks'
import type { CephInventory } from '@/lib/ceph/types'

import mockData from './mock-data.json'

/*
   The two sites of the demo production cluster: six nodes each, two monitors each, and a witness
   node that breaks the ties. Ready for stretch mode without running it, so that the demo shows both
   the site tolerance and the readiness check. The DR cluster has no site.
*/

export const DEMO_WITNESS = 'pve-witness'
export const DEMO_STRETCH_RULE = 'stretch_rule'

const SITES = ['lyon', 'paris']
const NODES_PER_SITE = 6

export type SiteOf = (host: string) => string

/** pve-node-01 to 06 in the first site, 07 to 12 in the second. */
export const demoSiteOf: SiteOf = host => SITES[Number(/\d+$/.exec(host)?.[0] ?? 1) > NODES_PER_SITE ? 1 : 0]

type DemoRow = { type?: string; vmid?: number; name?: string; node: string; status?: string; mem?: number; maxmem?: number }
const demoRows = (what: 'nodes' | 'resources') => (mockData as unknown as Record<string, { data: DemoRow[] }>)[`/api/v1/connections/demo-pve-cluster-001/${what}`].data
const inHa = (g: DemoRow) => g.status === 'running' && g.name?.includes('-prod-')
const sidOf = (g: DemoRow) => `${g.type === 'lxc' ? 'ct' : 'vm'}:${g.vmid}`

/** The HA resources of the demo production cluster: its running "prod" guests. */
export const demoHaResources = () => demoRows('resources').filter(inHa).map(g => ({ sid: sidOf(g), type: sidOf(g).slice(0, 2), state: 'started', max_restart: 1, max_relocate: 1 }))

function demoHa(): NonNullable<CephInventory['ha']> {
  const running = demoRows('resources').filter(g => g.status === 'running')
  const managed = running.filter(inHa)

  return {
    nodes: [...demoRows('nodes').map(n => ({ name: n.node, free: Number(n.maxmem) - Number(n.mem) })), { name: DEMO_WITNESS, free: 12 * 1024 ** 3 }],
    guests: managed.map(g => ({ id: sidOf(g), label: String(g.name), node: g.node, mem: Number(g.maxmem) })),
    together: [],
    apart: [],
    unmanaged: running.length - managed.length,
  }
}

/** Adds to a demo inventory what a cluster over two sites reports. */
export function demoOverTwoSites(inv: CephInventory): CephInventory {
  const pveNodes = [...(inv.pveNodes ?? []), DEMO_WITNESS]

  return {
    ...inv,
    pveNodes,
    pveNodeStatus: { ...inv.pveNodeStatus, [DEMO_WITNESS]: 'online' },
    monitors: { ...inv.monitors, list: inv.monitors.list.map(m => ({ ...m, crushLocation: { datacenter: m.name === DEMO_WITNESS ? 'witness' : demoSiteOf(m.name) } })) },
    stretch: { enabled: false, tiebreaker: null, degraded: false, recovering: false, electionStrategy: 3 },
    corosync: { nodes: pveNodes.map(name => ({ name, votes: 1, online: true })), qdevice: false },
    ha: demoHa(),
  }
}

/** The figures of a check run on the sites above. */
export function demoStretchReading({ pveNodes = [] }: CephInventory): StretchReading {
  const [near, far] = SITES.map(site => pveNodes.filter(n => n !== DEMO_WITNESS && demoSiteOf(n) === site).slice(0, 3))
  const pair = (from: string, to: string, avgMs: number, i: number): LatencyPair => ({ from, to, avgMs: avgMs + i * 0.03, maxMs: avgMs + 0.4 + i * 0.05, lossPct: 0 })

  return {
    defaults: { size: 4, minSize: 2 },
    latency: { pairs: near.flatMap((from, i) => far.map((to, j) => pair(from, to, 1.1, i + j))), error: null },
    tieLatency: { pairs: [...near, ...far].map((to, i) => pair(DEMO_WITNESS, to, 2.3, i)), error: null },
    tie: { node: DEMO_WITNESS, guests: [], resources: [], storages: [] },
    links: 2,
  }
}

/** A cluster without SSH: the latencies are not checked, everything else comes from its inventory. */
export function demoStretchReadingWithoutSsh({ pveNodes = [] }: CephInventory): StretchReading {
  const noSsh = { pairs: [], error: 'ssh-disabled' as const }

  return { defaults: { size: 3, minSize: 2 }, latency: noSsh, tieLatency: noSsh, tie: { node: pveNodes[pveNodes.length - 1], guests: [], resources: [], storages: [] }, links: 2 }
}

/** Three networks on bonded cards, as PVE would list them. The tie-breaker carries no data: it is not on the cluster network. */
export function demoCephNetworks({ pveNodes = [] }: CephInventory): CephNetworks {
  const bond = (n: number, address: string) => [
    { iface: `bond${n}`, type: 'bond', slaves: `ens${n}f0 ens${n}f1`, cidr: `${address}/24`, active: 1 },
    ...[0, 1].map(port => ({ iface: `ens${n}f${port}`, type: 'eth', active: 1 })),
  ]
  const ifaces = pveNodes.map((node, i) => [node, [
    { iface: 'vmbr0', type: 'bridge', bridge_ports: 'eno1', cidr: `10.10.0.${11 + i}/24`, active: 1 },
    { iface: 'eno1', type: 'eth', active: 1 },
    { iface: 'eno2', type: 'eth', cidr: `10.10.10.${11 + i}/24`, active: 1 },
    ...bond(1, `10.10.20.${11 + i}`),
    ...(node === DEMO_WITNESS ? [] : bond(2, `10.10.30.${11 + i}`)),
  ]])

  return clusterNetworks(
    { global: { 'public-network': '10.10.20.0/24', 'cluster-network': '10.10.30.0/24' } },
    pveNodes.map((node, i) => ({ node, ring0_addr: `10.10.10.${11 + i}` })),
    Object.fromEntries(ifaces),
  )
}
