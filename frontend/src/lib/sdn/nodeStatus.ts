// src/lib/sdn/nodeStatus.ts
// SDN state of every node, read from /cluster/resources (issue #1491).
//
// Proxmox publishes the local status of each zone on each node in the
// cluster resources, out of pmxcfs: no pvedaemon worker is taken, unlike
// /nodes/{node}/sdn/zones, which is protected and costs ~350 ms per node.
// The cluster `?pending=1` view only knows about configuration that is not
// applied yet; a node that missed the last apply (offline, failed reload, no
// `source /etc/network/interfaces.d/*`) only shows up here.
//
// PVE 9 lists them as `type: "network"`, `network-type: "zone"`; PVE 8 as
// `type: "sdn"` with the zone in `sdn`. The `?type=sdn` filter returns
// nothing on PVE 9, so the caller reads the whole list.

export type SdnZoneNodeState = 'available' | 'pending' | 'error' | string

export interface SdnNodeStatus {
  node: string
  /** Worst state of the node's zones. */
  status: 'ok' | 'pending' | 'error'
  zones: Array<{ zone: string; status: SdnZoneNodeState }>
}

/** Zone name and node of an SDN zone resource, or null for anything else. */
function zoneEntry(r: any): { node: string; zone: string; status: string } | null {
  if (!r || typeof r.node !== 'string' || !r.node) return null
  let zone: unknown = null
  if (r.type === 'network' && r['network-type'] === 'zone') zone = r.network
  else if (r.type === 'sdn') zone = r.sdn
  if (typeof zone !== 'string' || !zone) return null
  // The pseudo zone of the plain host bridges, not an SDN object.
  if (zone === 'localnetwork') return null
  return { node: r.node, zone, status: typeof r.status === 'string' ? r.status : 'unknown' }
}

/**
 * Per-node SDN status, sorted by node name. `keepZone` narrows the zones
 * looked at (a vDC tenant sees the zones of its own VNets only); a node left
 * with no zone is dropped.
 */
export function sdnNodeStatuses(resources: unknown, keepZone?: (zone: string) => boolean): SdnNodeStatus[] {
  if (!Array.isArray(resources)) return []
  const byNode = new Map<string, SdnNodeStatus>()

  for (const r of resources) {
    const e = zoneEntry(r)
    if (!e || (keepZone && !keepZone(e.zone))) continue
    let n = byNode.get(e.node)
    if (!n) {
      n = { node: e.node, status: 'ok', zones: [] }
      byNode.set(e.node, n)
    }
    n.zones.push({ zone: e.zone, status: e.status })
    if (e.status === 'error') n.status = 'error'
    else if (e.status === 'pending' && n.status === 'ok') n.status = 'pending'
  }

  return [...byNode.values()]
    .map(n => ({ ...n, zones: n.zones.sort((a, b) => a.zone.localeCompare(b.zone)) }))
    .sort((a, b) => a.node.localeCompare(b.node))
}

/** Nodes whose SDN configuration is not the cluster's applied one. */
export function nodesOutOfDate(nodes: SdnNodeStatus[]): { pending: string[]; error: string[] } {
  return {
    pending: nodes.filter(n => n.status === 'pending').map(n => n.node),
    error: nodes.filter(n => n.status === 'error').map(n => n.node),
  }
}
