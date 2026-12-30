import type { LatencyPair, StretchReading } from '@/lib/ceph/stretchReadiness'
import type { CephInventory } from '@/lib/ceph/types'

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
