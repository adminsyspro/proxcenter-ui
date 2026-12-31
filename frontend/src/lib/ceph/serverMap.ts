import { hostGroups, type HostGroup } from './hostMap'
import { pveStatusOfHost, resolvePveNode } from './osdTable'
import type { CephNetworks, ClusterNet, NodeAddress } from './serverNetworks'
import { siteOfHost, siteOfNode, type Site, type SiteLayout } from './siteTolerance'
import type { CephInventory } from './types'

/*
   Pure model of the server view of the overview: the servers in frames, one per site, and what links
   each of them to the networks of the cluster.
*/

/** Columns of servers over the width of the map, when the sites do not ask for more. */
const COLUMNS = 3

export interface ServerFrame {
  /** Null: the whole cluster, or the servers that are in no site. */
  site: Site | null
  /** The servers in no site of a cluster that has some. */
  outside: boolean
  columns: HostGroup[][]
}

function inColumns(hosts: HostGroup[], count: number): HostGroup[][] {
  const height = Math.ceil(hosts.length / Math.min(count, hosts.length))

  return Array.from({ length: Math.ceil(hosts.length / height) }, (_, i) => hosts.slice(i * height, (i + 1) * height))
}

/** Every server of the cluster, those without OSD included, under its site. Without sites: one frame. */
export function serverFrames(inv: CephInventory, layout: SiteLayout | null): ServerFrame[] {
  const nodes = inv.pveNodes ?? []
  const carrying = new Set((inv.osds?.list ?? []).map(o => resolvePveNode(o.host, nodes)))
  const hosts = hostGroups(inv, nodes.filter(n => !carrying.has(n)))

  if (hosts.length === 0) return []
  if (!layout) return [{ site: null, outside: false, columns: inColumns(hosts, COLUMNS) }]

  const at = new Map(hosts.map(h => [h.name, h.osds.length > 0 ? siteOfHost(h.name, layout) : siteOfNode(h.name, inv, layout)]))
  const known = new Set(layout.sites.map(s => s.name))
  const groups = [...layout.sites, null].map(site => ({
    site,
    outside: site === null,
    hosts: hosts.filter(h => (site ? at.get(h.name) === site.name : !known.has(at.get(h.name) ?? ''))),
  })).filter(g => g.hosts.length > 0)
  const each = Math.max(1, Math.floor(COLUMNS / groups.length))

  return groups.map(({ hosts: own, ...g }) => ({ ...g, columns: inColumns(own, each) }))
}

/** `cut`: the server is off. `none`: it is not on this network, or nobody could tell. */
export type PortState = 'on' | 'cut' | 'none'

export interface ServerLinks {
  off: boolean
  /** Its addresses; null when they were not read. */
  addresses: NodeAddress[] | null
  /** One per network, in their order. */
  ports: PortState[]
}

export function serverLinks(host: string, inv: Pick<CephInventory, 'pveNodes' | 'pveNodeStatus'>, networks: CephNetworks | null): ServerLinks {
  const node = resolvePveNode(host, inv.pveNodes)
  const off = pveStatusOfHost(host, inv) === 'offline'
  const addresses = (node && networks?.nodes[node]) || null
  const port = (net: ClusterNet): PortState => {
    if (off) return 'cut'

    return addresses?.some(a => a.net === net.id) ? 'on' : 'none'
  }

  return { off, addresses: off ? null : addresses, ports: (networks?.nets ?? []).map(port) }
}

export interface Lane {
  /** The last server of the column the line goes down to; -1 when none is on this network. */
  last: number
  /** At least one of them is on the network now. */
  live: boolean
}

/** The line of each network along one column of servers. */
export function lanesOf(column: ServerLinks[], nets: number): Lane[] {
  return Array.from({ length: nets }, (_, n) => ({
    last: column.findLastIndex(s => s.ports[n] !== 'none'),
    live: column.some(s => s.ports[n] === 'on'),
  }))
}
