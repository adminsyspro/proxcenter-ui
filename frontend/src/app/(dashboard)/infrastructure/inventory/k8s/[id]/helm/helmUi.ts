import type { HelmStatus, RevisionSummary } from '@/lib/k8s/helm/release'

export const HELM_ICON = 'simple-icons-helm'
export const PAGE_SIZES = [25, 50, 100]
/** How often a running rollback or uninstall is asked for its state. */
export const OPERATION_POLL_MS = 2_000

/** A release row as the list route serves it. */
export interface ReleaseRow extends Partial<RevisionSummary> {
  namespace: string
  name: string
  revision: number
  status: HelmStatus
  revisions: number
  pending?: boolean
}

/** A revision in full, as the revision route serves it. */
export interface RevisionDetail extends RevisionSummary {
  namespace: string
  name: string
  notes: string
  values: string
  computedValues: string
  manifest: string | null
  hooks: { name: string; kind: string; events: string[] }[]
}

export interface HelmOperation {
  id: string
  kind: 'rollback' | 'uninstall'
  status: 'running' | 'succeeded' | 'failed'
  error?: string
}

type ChipColor = 'success' | 'error' | 'warning' | 'default' | 'info'

export function statusColor(status: HelmStatus): ChipColor {
  if (status === 'deployed') return 'success'
  if (status === 'failed') return 'error'
  if (status.startsWith('pending') || status === 'uninstalling') return 'warning'
  return 'default'
}

export function chartLabel(r: { chart?: string; chartVersion?: string }): string {
  if (!r.chart) return ''
  return r.chartVersion ? `${r.chart}-${r.chartVersion}` : r.chart
}

/** Releases of the namespace (all when empty) whose name or chart holds the search. */
export function filterReleases(rows: ReleaseRow[], namespace: string, search: string): ReleaseRow[] {
  const q = search.trim().toLowerCase()
  return rows.filter(r => (!namespace || r.namespace === namespace) && (!q || r.name.toLowerCase().includes(q) || (r.chart ?? '').toLowerCase().includes(q)))
}

export function releaseKey(r: { namespace: string; name: string }): string {
  return `${r.namespace}/${r.name}`
}

export function releasePath(clusterId: string, r: { namespace: string; name: string }): string {
  return `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/helm/releases/${encodeURIComponent(r.namespace)}/${encodeURIComponent(r.name)}`
}

/** The revision a release runs: the newest deployed one, else the newest. */
export function currentRevision(revisions: RevisionSummary[]): number | null {
  const deployed = revisions.find(r => r.status === 'deployed')
  return (deployed ?? revisions[0])?.revision ?? null
}

/**
 * The two revisions a comparison opens on: the current one and the last one
 * before it that ran (a failed revision is usually the copy of an older one).
 */
export function defaultComparison(revisions: RevisionSummary[]): [number, number] | null {
  if (revisions.length < 2) return null
  const current = currentRevision(revisions) ?? revisions[0].revision
  const before = revisions.filter(r => r.revision < current)
  const older = (before.find(r => r.status !== 'failed') ?? before[0])?.revision ?? revisions.find(r => r.revision !== current)!.revision
  return [older, current]
}

export type CompareAspect = 'values' | 'computedValues' | 'manifest'

export function aspectText(d: RevisionDetail, aspect: CompareAspect): string {
  if (aspect === 'manifest') return d.manifest ?? ''
  return d[aspect]
}

const READ_ERRORS = new Set(['forbidden', 'not_found', 'auth_failed', 'unreachable', 'config'])

/** The translated key of a read failure. */
export function readErrorKey(code: string | null | undefined): string {
  return READ_ERRORS.has(code ?? '') ? (code as string) : 'unreachable'
}
