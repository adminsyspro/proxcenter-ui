import type { ClusterUtil } from './metrics'
import type { FleetProblem } from './fleet'
import { pct } from './metrics'

// The overview of the clusters of a tenant, from what the Kubernetes page
// already reads: the cluster rows, the usage and pods of the reachable ones,
// and the sweep's problems. No call of its own.

export interface OverviewCluster {
  id: string
  name: string
  distro?: string
  source?: string
  version?: string | null
  healthState?: string
  healthDetail?: { nodesReady?: number; nodesTotal?: number } | null
  proxmoxConnectionId?: string | null
}

export interface PodPhases { count: number; running: number; pending: number; failed: number }

/** One cluster as the mosaic shows it; null where the figure is not known. */
export interface ClusterTile {
  id: string
  name: string
  distro: string | null
  version: string | null
  healthState: string | null
  nodesReady: number | null
  nodesTotal: number | null
  pods: number | null
  cpuPct: number | null
  memPct: number | null
  critical: number
  warning: number
  /** The Proxmox cluster it runs on, null when on none. */
  host: string | null
}

export interface FleetOverview {
  clusters: { total: number; healthy: number; degraded: number; unreachable: number }
  nodes: { ready: number; total: number }
  /** The pods of the clusters read so far, by phase, and how many clusters that is. */
  pods: PodPhases & { clusters: number }
  problems: { critical: number; warning: number; clusters: number }
  /** The causes of the problems, the most frequent first. */
  reasons: { reason: string; count: number; critical: boolean }[]
  capacity: { cpuUsedMilli: number; cpuAllocMilli: number; memUsedBytes: number; memAllocBytes: number; cpuPct: number; memPct: number; clusters: number } | null
  tiles: ClusterTile[]
  topProblems: FleetProblem[]
  versions: { version: string; count: number; distros: string[] }[]
  sources: { deployed: number; imported: number }
  /** The Proxmox cluster each runs on; `name` null for the clusters on no Proxmox. */
  hosting: { name: string | null; clusters: number; nodes: number }[]
}

const TOP = 5
const REASONS = 6

/** The pods of a list by phase; Succeeded and Unknown count in the total only. */
export function podPhases(items: { summary?: Record<string, string> }[]): PodPhases {
  const out = { count: items.length, running: 0, pending: 0, failed: 0 }
  for (const i of items) {
    const phase = i.summary?.['phase']
    if (phase === 'Running') out.running++
    else if (phase === 'Pending') out.pending++
    else if (phase === 'Failed') out.failed++
  }
  return out
}

/** v1.37.2+k3s1 and v1.37.2 are the same Kubernetes. */
const baseVersion = (v: string) => v.split('+')[0]

function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0)
  const pb = b.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** Unreachable first, then degraded, then the rest. */
function trouble(state: string | null): number {
  if (state === 'unreachable' || state === 'auth_failed') return 0
  if (state === 'degraded' || state === 'stale') return 1
  return 2
}

export function fleetOverview(input: {
  clusters: OverviewCluster[]
  util: Record<string, ClusterUtil | null | undefined>
  pods: Record<string, PodPhases | null | undefined>
  problems: FleetProblem[] | null
  connectionNames: Record<string, string>
}): FleetOverview {
  const { clusters, util, pods, problems, connectionNames } = input
  const list = problems ?? []

  const perCluster = new Map<string, { critical: number; warning: number }>()
  const reasons = new Map<string, { count: number; critical: boolean }>()
  for (const p of list) {
    const c = perCluster.get(p.clusterId) ?? { critical: 0, warning: 0 }
    c[p.severity]++
    perCluster.set(p.clusterId, c)
    const r = reasons.get(p.reason) ?? { count: 0, critical: false }
    reasons.set(p.reason, { count: r.count + 1, critical: r.critical || p.severity === 'critical' })
  }

  const state = { total: clusters.length, healthy: 0, degraded: 0, unreachable: 0 }
  const nodes = { ready: 0, total: 0 }
  const podCount = { count: 0, running: 0, pending: 0, failed: 0, clusters: 0 }
  const versions = new Map<string, { count: number; distros: Set<string> }>()
  const sources = { deployed: 0, imported: 0 }
  const hosting = new Map<string | null, { clusters: number; nodes: number }>()
  let cap = { cpuUsedMilli: 0, cpuAllocMilli: 0, memUsedBytes: 0, memAllocBytes: 0, clusters: 0 }
  const tiles: ClusterTile[] = []

  for (const c of clusters) {
    if (c.healthState === 'healthy') state.healthy++
    else if (c.healthState === 'degraded' || c.healthState === 'stale') state.degraded++
    else if (c.healthState === 'unreachable' || c.healthState === 'auth_failed') state.unreachable++
    nodes.ready += c.healthDetail?.nodesReady ?? 0
    nodes.total += c.healthDetail?.nodesTotal ?? 0

    const p = pods[c.id]
    if (p) {
      podCount.count += p.count
      podCount.running += p.running
      podCount.pending += p.pending
      podCount.failed += p.failed
      podCount.clusters++
    }

    const u = util[c.id]
    if (u) {
      cap = {
        cpuUsedMilli: cap.cpuUsedMilli + u.cpuUsedMilli, cpuAllocMilli: cap.cpuAllocMilli + u.cpuAllocMilli,
        memUsedBytes: cap.memUsedBytes + u.memUsedBytes, memAllocBytes: cap.memAllocBytes + u.memAllocBytes,
        clusters: cap.clusters + 1,
      }
    }

    if (c.version) {
      const v = versions.get(baseVersion(c.version)) ?? { count: 0, distros: new Set<string>() }
      v.count++
      if (c.distro) v.distros.add(c.distro)
      versions.set(baseVersion(c.version), v)
    }
    if (c.source === 'imported') sources.imported++
    else sources.deployed++

    const host = c.proxmoxConnectionId ? (connectionNames[c.proxmoxConnectionId] ?? c.proxmoxConnectionId) : null
    const h = hosting.get(host) ?? { clusters: 0, nodes: 0 }
    hosting.set(host, { clusters: h.clusters + 1, nodes: h.nodes + (c.healthDetail?.nodesTotal ?? 0) })

    const pr = perCluster.get(c.id) ?? { critical: 0, warning: 0 }
    tiles.push({
      id: c.id, name: c.name, distro: c.distro ?? null, version: c.version ?? null, healthState: c.healthState ?? null,
      nodesReady: c.healthDetail?.nodesReady ?? null, nodesTotal: c.healthDetail?.nodesTotal ?? null,
      pods: p ? p.count : null, cpuPct: u ? u.cpuPct : null, memPct: u ? u.memPct : null,
      critical: pr.critical, warning: pr.warning, host,
    })
  }

  const rank = (p: FleetProblem) => (p.severity === 'critical' ? 0 : 1)

  return {
    clusters: state,
    nodes,
    pods: podCount,
    problems: { critical: list.filter(p => p.severity === 'critical').length, warning: list.filter(p => p.severity === 'warning').length, clusters: perCluster.size },
    reasons: [...reasons.entries()]
      .map(([reason, r]) => ({ reason, ...r }))
      .sort((a, b) => b.count - a.count || Number(b.critical) - Number(a.critical) || a.reason.localeCompare(b.reason))
      .slice(0, REASONS),
    capacity: cap.clusters > 0 ? { ...cap, cpuPct: pct(cap.cpuUsedMilli, cap.cpuAllocMilli), memPct: pct(cap.memUsedBytes, cap.memAllocBytes) } : null,
    tiles: tiles.sort((a, b) => trouble(a.healthState) - trouble(b.healthState) || b.critical - a.critical || b.warning - a.warning || a.name.localeCompare(b.name)),
    topProblems: [...list].sort((a, b) => rank(a) - rank(b) || b.lastSeen.localeCompare(a.lastSeen)).slice(0, TOP),
    versions: [...versions.entries()]
      .map(([version, v]) => ({ version, count: v.count, distros: [...v.distros].sort((a, b) => a.localeCompare(b)) }))
      .sort((a, b) => compareVersions(b.version, a.version)),
    sources,
    hosting: [...hosting.entries()]
      .map(([name, h]) => ({ name, ...h }))
      .sort((a, b) => (a.name === null ? 1 : 0) - (b.name === null ? 1 : 0) || b.clusters - a.clusters || (a.name ?? '').localeCompare(b.name ?? '')),
  }
}
