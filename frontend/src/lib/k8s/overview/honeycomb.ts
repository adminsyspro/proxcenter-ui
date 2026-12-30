// The cells of the overview's "Cluster status" honeycomb: one per node, per
// node condition, per pod (per namespace beyond HONEYCOMB_POD_LIMIT pods) and
// per certificate. A pod is coloured the way the problems list ranks it.
// Pure: no I/O.

import type { ResourceListItem } from '../types'
import type { CertInfo } from '../server/certificates'
import { podIssue } from '../issues'

export type Tone = 'ok' | 'warn' | 'bad' | 'unknown'

export interface Cell {
  id: string
  label: string
  tone: Tone
  /** Why it is not green: an issue reason (nodeNotReady, crashLoop...) or notReady. */
  reason?: string
  /** Condition name for a condition cell, raw pod reason for a pod. */
  detail?: string
  /** Namespace cells: their pods. */
  counts?: { total: number; bad: number; warn: number }
  /** Certificate cells: whole days to the expiry, negative once expired. */
  daysLeft?: number
  target?: { kind: 'node' | 'pod' | 'namespace'; name: string; namespace?: string }
}

export const HONEYCOMB_POD_LIMIT = 150
export const CERT_WARN_DAYS = 30
const CONDITIONS = ['Ready', 'MemoryPressure', 'DiskPressure', 'PIDPressure'] as const
const DAY_MS = 86_400_000
const RANK: Record<Tone, number> = { ok: 0, unknown: 1, warn: 2, bad: 3 }

export function nodeCells(nodes: ResourceListItem[]): Cell[] {
  return nodes.map(n => {
    const target = { kind: 'node' as const, name: n.name }
    if (n.summary?.ready !== 'True') return { id: n.name, label: n.name, tone: 'bad', reason: 'nodeNotReady', target }
    if (n.summary?.unschedulable === 'true') return { id: n.name, label: n.name, tone: 'warn', reason: 'nodeCordoned', target }
    return { id: n.name, label: n.name, tone: 'ok', target }
  })
}

export function conditionCells(nodes: ResourceListItem[]): Cell[] {
  return nodes.flatMap(n => {
    const pressure = new Set((n.summary?.pressure ?? '').split(',').filter(Boolean))
    return CONDITIONS.map(cond => {
      const cell: Cell = { id: `${n.name}:${cond}`, label: n.name, detail: cond, tone: 'ok', target: { kind: 'node', name: n.name } }
      if (cond === 'Ready' && n.summary?.ready !== 'True') return { ...cell, tone: 'bad', reason: 'nodeNotReady' }
      if (pressure.has(cond)) return { ...cell, tone: 'warn', reason: 'nodePressure' }
      return cell
    })
  })
}

function podCell(p: ResourceListItem): Cell {
  const base = { id: `${p.namespace}/${p.name}`, label: p.name, detail: p.summary?.reason || undefined, target: { kind: 'pod' as const, name: p.name, namespace: p.namespace } }
  const issue = podIssue(p)
  if (issue) return { ...base, tone: issue.severity === 'critical' ? 'bad' : 'warn', reason: issue.reason }
  const phase = p.summary?.phase
  if (phase === 'Succeeded') return { ...base, tone: 'ok' }
  if (phase !== 'Running') return { ...base, tone: 'unknown' }
  const m = /^(\d+)\/(\d+)$/.exec(p.summary?.ready ?? '')
  if (m && Number(m[1]) < Number(m[2])) return { ...base, tone: 'warn', reason: 'notReady' }
  return { ...base, tone: 'ok' }
}

/** One cell per pod, or per namespace (worst state, counts) when there are more than HONEYCOMB_POD_LIMIT. */
export function podCells(pods: ResourceListItem[]): { cells: Cell[]; grouped: boolean } {
  const cells = pods.map(podCell)
  if (cells.length <= HONEYCOMB_POD_LIMIT) return { cells, grouped: false }
  const byNs = new Map<string, Cell>()
  cells.forEach((c, i) => {
    const ns = pods[i].namespace ?? ''
    const g = byNs.get(ns) ?? { id: `ns:${ns}`, label: ns, tone: 'ok' as Tone, counts: { total: 0, bad: 0, warn: 0 }, target: { kind: 'namespace' as const, name: ns } }
    g.counts!.total++
    if (c.tone === 'bad') g.counts!.bad++
    if (c.tone === 'warn') g.counts!.warn++
    if (RANK[c.tone] > RANK[g.tone]) g.tone = c.tone
    byNs.set(ns, g)
  })
  return { cells: [...byNs.values()].sort((a, b) => a.label.localeCompare(b.label)), grouped: true }
}

/** One cell per certificate; a grey API server cell when its certificate could not be read. */
export function certCells(certs: CertInfo[], now = Date.now(), apiServerError?: string): Cell[] {
  const unread: Cell[] = apiServerError && !certs.some(c => c.id === 'apiserver')
    ? [{ id: 'apiserver', label: 'apiserver', tone: 'unknown', reason: 'notRead' }]
    : []
  return [...unread, ...certs.map(c => {
    const daysLeft = Math.floor((Date.parse(c.notAfter) - now) / DAY_MS)
    let tone: Tone = 'ok'
    if (daysLeft < 0) tone = 'bad'
    else if (daysLeft < CERT_WARN_DAYS) tone = 'warn'
    return { id: c.id, label: c.id, detail: c.subject, tone, daysLeft }
  })]
}

export function toneCounts(cells: Cell[]): Record<Tone, number> {
  const out: Record<Tone, number> = { ok: 0, warn: 0, bad: 0, unknown: 0 }
  for (const c of cells) out[c.tone]++
  return out
}
