import type { Severity, SeverityCounts, Vulnerability, VulnDetail, VulnRow } from '@/lib/k8s/vulnerabilities/model'

export type { Severity, SeverityCounts, Vulnerability, VulnDetail, VulnRow }

export const VULN_ICON = 'ri-bug-line'
export const PAGE_SIZES = [25, 50, 100]
export const COUNT_KEYS = ['critical', 'high', 'medium', 'low'] as const

type ChipColor = 'error' | 'warning' | 'info' | 'default'

export function severityColor(s: Severity | (typeof COUNT_KEYS)[number]): ChipColor {
  const k = s.toLowerCase()
  if (k === 'critical') return 'error'
  if (k === 'high') return 'warning'
  if (k === 'medium') return 'info'
  return 'default'
}

/** Reports of the namespace (all when empty) whose workload, container or image holds the search. */
export function filterRows(rows: VulnRow[], namespace: string, search: string): VulnRow[] {
  const q = search.trim().toLowerCase()
  return rows.filter(r => (!namespace || r.namespace === namespace)
    && (!q || [r.workloadName, r.container, r.image].some(v => (v ?? '').toLowerCase().includes(q))))
}

/** Findings of a severity (all when empty), fixable only when asked, whose id, package or title holds the search. */
export function filterFindings(list: Vulnerability[], severity: string, fixableOnly: boolean, search: string): Vulnerability[] {
  const q = search.trim().toLowerCase()
  return list.filter(v => (!severity || v.severity === severity)
    && (!fixableOnly || !!v.fixed)
    && (!q || [v.id, v.package, v.title].some(x => (x ?? '').toLowerCase().includes(q))))
}

export function rowKey(r: { namespace: string; name: string }): string {
  return `${r.namespace}/${r.name}`
}

export function reportPath(clusterId: string, r: { namespace: string; name: string }): string {
  return `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/vulnerabilities/${encodeURIComponent(r.namespace)}/${encodeURIComponent(r.name)}`
}

const READ_ERRORS = new Set(['forbidden', 'not_found', 'auth_failed', 'unreachable', 'config'])

export function readErrorKey(code: string | null | undefined): string {
  return READ_ERRORS.has(code ?? '') ? (code as string) : 'unreachable'
}
