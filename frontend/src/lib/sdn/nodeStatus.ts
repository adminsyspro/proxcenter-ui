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

/**
 * Progress of an SDN apply, node by node, from two real milestones per node.
 *
 * 1. Reload launched. The apply task (`reloadnetworkall`) walks the nodes one
 *    after the other and logs `<node>: reloading network config` as it starts
 *    each node's reload; once the task has ended, every node has been reached.
 * 2. Confirmed up to date. Every apply bumps the cluster SDN version, so a node
 *    goes `pending` until it has reloaded, then back to `available`. Proxmox
 *    republishes that state in /cluster/resources about every 10 s, so right
 *    after the task a node that was up to date before may still show its old
 *    `available`. A node is confirmed when it is up to date and either was
 *    behind when the apply started, was seen pending since, or one publishing
 *    cycle has passed since the task ended (`settled`).
 */
export interface ApplyTracker {
  /** Nodes behind (pending or error) when the apply started. */
  behind: Set<string>
  /** Nodes seen pending or in error since. */
  seenPending: Set<string>
}

export interface ApplyProgress {
  total: number
  /** Nodes whose reload the task has launched. */
  launched: number
  /** Node whose reload is being launched, while the task runs. */
  current: string | null
  /** Nodes confirmed up to date. */
  confirmed: number
  /** Nodes not confirmed yet. */
  waiting: string[]
}

export function startApplyTracker(nodes: SdnNodeStatus[]): ApplyTracker {
  return { behind: new Set(nodes.filter(n => n.status !== 'ok').map(n => n.node)), seenPending: new Set() }
}

/** Nodes the apply task has started reloading, in order, from its log lines. */
export function reloadsLaunched(logLines: ReadonlyArray<{ n?: unknown; t?: unknown }> | undefined): string[] {
  const out: string[] = []
  for (const l of logLines ?? []) {
    const text = typeof l?.t === 'string' ? l.t.trim() : ''
    const suffix = ': reloading network config'
    if (!text.endsWith(suffix)) continue
    const node = text.slice(0, -suffix.length)
    if (node && !node.includes(' ') && !out.includes(node)) out.push(node)
  }
  return out
}

export function applyProgress(
  tracker: ApplyTracker,
  nodes: SdnNodeStatus[],
  launchedNodes: string[],
  taskDone: boolean,
  settled: boolean,
): ApplyProgress {
  for (const n of nodes) if (n.status !== 'ok') tracker.seenPending.add(n.node)
  const names = new Set(nodes.map(n => n.node))
  const launched = taskDone ? nodes.length : launchedNodes.filter(n => names.has(n)).length
  const waiting: string[] = []
  let confirmed = 0
  for (const n of nodes) {
    const reloaded = settled || tracker.behind.has(n.node) || tracker.seenPending.has(n.node)
    if (taskDone && n.status === 'ok' && reloaded) confirmed++
    else waiting.push(n.node)
  }
  return {
    total: nodes.length,
    launched,
    current: taskDone ? null : launchedNodes.at(-1) ?? null,
    confirmed,
    waiting,
  }
}

/** Share of the two milestones reached, 0 to 100. */
export function applyPercent(p: ApplyProgress): number {
  return p.total > 0 ? Math.round((100 * (p.launched + p.confirmed)) / (2 * p.total)) : 0
}
