// The overview's Proxmox history: which VM graph paths to ask for (through
// the existing /connections/:id/rrd/batch route) and how to merge the rows of
// each node into one series per metric. Pure: no I/O.

import type { NodeVm } from '../server/nodeVms'
import { NODE_COLORS } from '@/components/dashboard/widgets/themeColors'

export type HistoryMetric = 'cpu' | 'ram' | 'net' | 'disk'

/** The batch route's own cap (RRD_BATCH_MAX_PATHS). */
const BATCH_MAX = 50

type RrdRow = { time?: number; cpu?: number; mem?: number; maxmem?: number; netin?: number; netout?: number; diskread?: number; diskwrite?: number }

/** The palette less the app's selection orange and the critical red: a node is neither. */
const SERIES_COLORS = NODE_COLORS.filter(c => c !== '#f97316' && c !== '#ef4444')

/**
 * The colour of the i-th node of a graph. The palette runs through near hues
 * (indigo, violet, purple...): stepping by 5 over its 14 colours puts distant
 * hues side by side, and still uses each once before any repeats.
 */
export function nodeColor(i: number): string {
  return SERIES_COLORS[(i * 5) % SERIES_COLORS.length]
}

export function rrdPathOf(v: NodeVm): string | null {
  if (!v.pveNode || !v.vmid || !v.type) return null
  return `/nodes/${v.pveNode}/${v.type}/${v.vmid}`
}

export function batchesOf(vms: NodeVm[]): { connectionId: string; paths: string[] }[] {
  const byConn = new Map<string, string[]>()
  for (const v of vms) {
    const path = rrdPathOf(v)
    if (!path || !v.connectionId) continue
    byConn.set(v.connectionId, [...(byConn.get(v.connectionId) ?? []), path])
  }
  const out: { connectionId: string; paths: string[] }[] = []
  for (const [connectionId, paths] of byConn) {
    for (let i = 0; i < paths.length; i += BATCH_MAX) out.push({ connectionId, paths: paths.slice(i, i + BATCH_MAX) })
  }
  return out
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function valueOf(r: RrdRow, metric: HistoryMetric): number | null {
  switch (metric) {
    // Proxmox counts a little over the VM's size at times (QEMU's own share): never past 100 %.
    case 'cpu': return num(r.cpu) ? Math.min(100, r.cpu * 100) : null
    case 'ram': return num(r.mem) && num(r.maxmem) && r.maxmem > 0 ? Math.min(100, (r.mem / r.maxmem) * 100) : null
    case 'net': return num(r.netin) && num(r.netout) ? r.netin + r.netout : null
    case 'disk': return num(r.diskread) && num(r.diskwrite) ? r.diskread + r.diskwrite : null
  }
}

/** One row per time, a key per node: percent for CPU and RAM, bytes per second for network and disk. */
export function mergeSeries(perNode: { node: string; rows: RrdRow[] }[], metric: HistoryMetric): { time: number; [node: string]: number }[] {
  const byTime = new Map<number, { time: number; [node: string]: number }>()
  for (const { node, rows } of perNode) {
    for (const r of rows) {
      const v = valueOf(r, metric)
      if (v === null || !num(r.time)) continue
      const row = byTime.get(r.time) ?? { time: r.time }
      row[node] = v
      byTime.set(r.time, row)
    }
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}
