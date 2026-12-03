// The per-node RRD series behind the node and cluster gauge widgets: the raw
// points PVE returns, the sparkline point they become, and the loader both
// widgets ran in their own copy. Moved here unchanged.

import { mapTimeRange, sliceToRange } from './timeRangeUtils'

/** One point of /nodes/{node}/rrddata, under the names the PVE versions use. */
export interface RrdRawPoint {
  time?: number
  t?: number
  timestamp?: number
  cpu?: number | null
  cpu_avg?: number | null
  mem?: number | null
  memused?: number | null
  maxmem?: number | null
  memtotal?: number | null
  netin?: number | null
  netout?: number | null
  iowait?: number | null
}

/** One sparkline point: CPU and RAM in %, the network in bytes per second, IO wait in %. */
export interface NodeSeriesPoint {
  t: number
  cpu: number
  ram: number
  netin: number
  netout: number
  iowait: number
}

/** The node the trends are keyed and grouped by. */
export interface RrdNode {
  connId: string
  node?: string
  name: string
  status?: string
}

export type NodeSeriesByKey = Record<string, NodeSeriesPoint[]>

/** Turns the raw points into sparkline points, oldest first. Ratios up to 1.5 are read as fractions. */
export function buildSeries(raw: readonly RrdRawPoint[] | null | undefined): NodeSeriesPoint[] {
  const out: NodeSeriesPoint[] = []

  for (const p of (raw || [])) {
    const t = p.time || p.t || p.timestamp

    if (!t) continue
    const cpuRaw = p.cpu ?? p.cpu_avg
    const cpu = cpuRaw != null ? Math.max(0, Math.min(100, Math.round(cpuRaw <= 1.5 ? cpuRaw * 100 : cpuRaw))) : 0
    const memRaw = p.mem ?? p.memused
    const maxMem = p.maxmem ?? p.memtotal
    let ram = 0

    if (memRaw != null) {
      if (memRaw <= 1.5) ram = Math.round(memRaw * 100)
      else if (maxMem != null && maxMem > 0) ram = Math.round((memRaw / maxMem) * 100)
    }

    out.push({ t, cpu, ram, netin: p.netin ?? 0, netout: p.netout ?? 0, iowait: p.iowait != null ? Math.round(p.iowait * 100 * 10) / 10 : 0 })
  }

  return out.sort((a, b) => a.t - b.t)
}

/** The key a node's series is stored under. */
export const nodeSeriesKey = (n: RrdNode) => `${n.connId}:${n.node || n.name}`

/** The online nodes to fetch, by connection. */
export function groupOnlineNodes(nodes: readonly RrdNode[]): Record<string, string[]> {
  const grouped: Record<string, string[]> = {}

  for (const n of nodes) {
    if (n.status !== 'online') continue
    if (!grouped[n.connId]) grouped[n.connId] = []
    grouped[n.connId].push(n.node || n.name)
  }

  return grouped
}

/** The answer of the RRD route: a bare array, `{ data: [...] }` or `{ data: { ... } }`. */
function rawPoints(json: unknown): RrdRawPoint[] {
  if (Array.isArray(json)) return json
  if (json && typeof json === 'object' && 'data' in json) {
    const { data } = json

    if (Array.isArray(data)) return data
    if (data && typeof data === 'object') return Object.values(data)
  }

  return []
}

/**
 * Fetches the RRD of every grouped node, one request each, and keeps the
 * non-empty series. A node whose request fails is left out.
 */
export async function loadNodeRrdSeries(grouped: Record<string, string[]>, timeRange: string | undefined, signal: AbortSignal): Promise<NodeSeriesByKey> {
  const results = await Promise.all(
    Object.entries(grouped).flatMap(([connId, nodeNames]) =>
      nodeNames.map(async (name) => {
        try {
          const res = await fetch(
            `/api/v1/connections/${encodeURIComponent(connId)}/rrd?path=${encodeURIComponent(`/nodes/${name}`)}&timeframe=${mapTimeRange(timeRange).rrdTimeframe}`,
            { cache: 'no-store', signal }
          )

          if (!res.ok) return null
          const json: unknown = await res.json()

          return { key: `${connId}:${name}`, series: sliceToRange(buildSeries(rawPoints(json)), timeRange) }
        } catch { return null }
      })
    )
  )

  const map: NodeSeriesByKey = {}

  for (const r of results) { if (r && r.series.length > 0) map[r.key] = r.series }

  return map
}

/**
 * The cluster sparkline: the node series averaged point by point along the
 * longest one (CPU, RAM and IO wait averaged, the network summed).
 */
export function mergeClusterSeries(nodeKeys: readonly string[], allTrends: NodeSeriesByKey): NodeSeriesPoint[] {
  const allSeries = nodeKeys.map(k => allTrends[k] || []).filter(s => s.length > 0)

  if (allSeries.length === 0) return []
  const base = allSeries.reduce<NodeSeriesPoint[]>((longest, s) => s.length > longest.length ? s : longest, [])

  return base.map((point, i) => {
    let cpu = 0, ram = 0, netin = 0, netout = 0, iowait = 0, count = 0

    for (const s of allSeries) {
      if (s[i]) { cpu += s[i].cpu || 0; ram += s[i].ram || 0; netin += s[i].netin || 0; netout += s[i].netout || 0; iowait += s[i].iowait || 0; count++ }
    }

    if (count === 0) return { t: point.t, cpu: 0, ram: 0, netin: 0, netout: 0, iowait: 0 }

    return { t: point.t, cpu: Math.round(cpu / count), ram: Math.round(ram / count), netin, netout, iowait: Math.round(iowait / count * 10) / 10 }
  })
}
