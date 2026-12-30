// The cluster history laid on a time axis: periods cut into slots, how busy
// each slot is, one line per resource with its marks, and the filters.

import type { TimelineEntry } from '@/lib/k8s/server/timeline'

export type PeriodKey = '1h' | '24h' | '7d' | '30d'
export interface Period { ms: number; bucketMs: number }

const MIN = 60_000
const HOUR = 60 * MIN

/** About sixty slots per period, wide enough to read on a line. */
export const PERIODS: Record<PeriodKey, Period> = {
  '1h': { ms: HOUR, bucketMs: MIN },
  '24h': { ms: 24 * HOUR, bucketMs: 30 * MIN },
  '7d': { ms: 7 * 24 * HOUR, bucketMs: 3 * HOUR },
  '30d': { ms: 30 * 24 * HOUR, bucketMs: 12 * HOUR },
}

export const slotCount = (p: Period): number => Math.round(p.ms / p.bucketMs)

/** The slot an entry falls in, -1 before the period; the period's end falls in its last slot. */
export function bucketOf(at: string, since: number, p: Period): number {
  const t = Date.parse(at)
  if (Number.isNaN(t) || t < since) return -1
  return Math.min(slotCount(p) - 1, Math.floor((t - since) / p.bucketMs))
}

export type Severity = 'normal' | 'warning' | 'error'
const RANK: Record<Severity, number> = { normal: 0, warning: 1, error: 2 }

export function severityOf(e: TimelineEntry): Severity {
  if (e.source === 'action') return e.status === 'success' ? 'normal' : 'error'
  if (e.source === 'event') return e.type === 'Warning' ? 'warning' : 'normal'
  return 'normal'
}

export interface Slot { total: number; problems: number }

/** Entries and problems per slot. */
export function density(entries: TimelineEntry[], since: number, p: Period): Slot[] {
  const slots: Slot[] = Array.from({ length: slotCount(p) }, () => ({ total: 0, problems: 0 }))
  for (const e of entries) {
    const b = bucketOf(e.at, since, p)
    if (b < 0) continue
    slots[b].total++
    if (severityOf(e) !== 'normal') slots[b].problems++
  }
  return slots
}

const KIND_NAMES: Record<string, string> = Object.fromEntries([
  'Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job', 'CronJob', 'Service', 'Endpoints', 'Ingress',
  'ConfigMap', 'Secret', 'PersistentVolumeClaim', 'PersistentVolume', 'Node', 'Namespace', 'HorizontalPodAutoscaler',
  'Kustomization', 'HelmRelease', 'HelmRepository', 'HelmChart', 'GitRepository', 'OCIRepository', 'Application',
].map(k => [k.toLowerCase(), k]).concat([['pvc', 'PersistentVolumeClaim'], ['pv', 'PersistentVolume']]))

/** A kind as Kubernetes writes it (Kubernetes kinds are not translated). */
export function kindName(kind: string): string {
  return KIND_NAMES[kind.toLowerCase()] ?? (kind.charAt(0).toUpperCase() + kind.slice(1))
}

export interface Mark {
  bucket: number
  source: TimelineEntry['source']
  count: number
  severity: Severity
  entries: TimelineEntry[]
}
/** A repeated event, from the slot of its first sighting (0 when before the period) to its last. */
export interface Run { from: number; to: number; severity: Severity }
export interface Lane { key: string; kind: string; namespace?: string; name: string; last: string; marks: Mark[]; runs: Run[] }
export interface LaneGroup { namespace: string; lanes: Lane[] }

const SOURCE_ORDER: TimelineEntry['source'][] = ['event', 'rollout', 'action']

/**
 * One line per resource, grouped by namespace (cluster-wide resources first,
 * then by name), the latest active first; one mark per slot and source.
 */
export function lanesOf(entries: TimelineEntry[], since: number, p: Period): LaneGroup[] {
  const lanes = new Map<string, Lane & { byMark: Map<string, Mark> }>()
  for (const e of entries) {
    const b = bucketOf(e.at, since, p)
    if (b < 0) continue
    const kind = e.kind.toLowerCase()
    const key = `${e.namespace ?? ''}/${kind}/${e.name}`
    let lane = lanes.get(key)
    if (!lane) {
      lane = { key, kind, namespace: e.namespace, name: e.name, last: e.at, marks: [], runs: [], byMark: new Map() }
      lanes.set(key, lane)
    }
    if (Date.parse(e.at) > Date.parse(lane.last)) lane.last = e.at
    const mk = `${b}/${e.source}`
    let mark = lane.byMark.get(mk)
    if (!mark) {
      mark = { bucket: b, source: e.source, count: 0, severity: 'normal', entries: [] }
      lane.byMark.set(mk, mark)
    }
    mark.count++
    mark.entries.push(e)
    const s = severityOf(e)
    if (RANK[s] > RANK[mark.severity]) mark.severity = s
    if (e.source === 'event' && e.firstAt) {
      const from = Math.max(0, bucketOf(e.firstAt, since, p))
      if (from < b && !lane.runs.some(r => r.from === from && r.to === b && r.severity === s)) lane.runs.push({ from, to: b, severity: s })
    }
  }
  const groups = new Map<string, Lane[]>()
  for (const { byMark, ...lane } of lanes.values()) {
    lane.marks = [...byMark.values()].sort((a, b) => a.bucket - b.bucket || SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source))
    const ns = lane.namespace ?? ''
    groups.set(ns, [...(groups.get(ns) ?? []), lane])
  }
  const byLatest = (a: Lane, b: Lane) => Date.parse(b.last) - Date.parse(a.last) || a.name.localeCompare(b.name)
  for (const ls of groups.values()) ls.sort(byLatest)
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([namespace, lanes]) => ({ namespace, lanes }))
}

export type SourceFilter = 'all' | TimelineEntry['source']
export interface Span { from: string; to: string }
export interface Filters { source: SourceFilter; problemsOnly: boolean; search: string; span: Span | null }

function haystack(e: TimelineEntry): string {
  const words = [e.kind, e.namespace ?? '', e.name]
  if (e.source === 'event') words.push(e.reason, e.message)
  else if (e.source === 'rollout') words.push(...e.images, ...e.previousImages)
  else words.push(e.action, e.user ?? '')
  return words.join(' ').toLowerCase()
}

export function matches(e: TimelineEntry, f: Filters): boolean {
  if (f.source !== 'all' && e.source !== f.source) return false
  if (f.problemsOnly && severityOf(e) === 'normal') return false
  if (f.span) {
    const t = Date.parse(e.at)
    if (t < Date.parse(f.span.from) || t >= Date.parse(f.span.to)) return false
  }
  const terms = f.search.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length) {
    const h = haystack(e)
    if (!terms.every(term => h.includes(term))) return false
  }
  return true
}

export function sourceCounts(entries: TimelineEntry[]): Record<SourceFilter, number> {
  const out: Record<SourceFilter, number> = { all: entries.length, event: 0, rollout: 0, action: 0 }
  for (const e of entries) out[e.source]++
  return out
}
