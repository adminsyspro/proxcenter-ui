import type {
  GitOpsAction, GitOpsDetail, GitOpsKind, GitOpsRow, GitOpsTool, HealthState, SyncState,
} from '@/lib/k8s/gitops/model'

export type { GitOpsAction, GitOpsDetail, GitOpsKind, GitOpsRow, GitOpsTool }

export const GITOPS_ICON = 'ri-git-merge-line'
export const PAGE_SIZES = [25, 50, 100]
/** How often an object is read again while the controller works on an action. */
export const FOLLOW_POLL_MS = 3_000
/** A follow gives up after this; the drawer still shows the latest state. */
export const FOLLOW_MAX_MS = 120_000

export const TOOL_LOGO: Record<GitOpsTool, string> = {
  argocd: '/images/argo-logo.svg',
  flux: '/images/flux-logo.svg',
}

export interface GitOpsListBody {
  argocd: boolean
  flux: boolean
  rows: GitOpsRow[]
  truncated: boolean
  failed: { kind: GitOpsKind; errorCode: string }[]
}

type ChipColor = 'success' | 'error' | 'warning' | 'default' | 'info'

export function syncColor(s: SyncState): ChipColor {
  if (s === 'synced') return 'success'
  if (s === 'out_of_sync') return 'warning'
  if (s === 'failed') return 'error'
  return 'default'
}

export function healthColor(h: HealthState): ChipColor {
  if (h === 'healthy') return 'success'
  if (h === 'degraded' || h === 'missing') return 'error'
  if (h === 'progressing') return 'info'
  if (h === 'suspended') return 'warning'
  return 'default'
}

/** Rows of the kind (all when empty) and namespace (the object's or the one it deploys into) holding the search. */
export function filterRows(rows: GitOpsRow[], namespace: string, kind: string, search: string): GitOpsRow[] {
  const q = search.trim().toLowerCase()
  return rows.filter(r =>
    (!namespace || r.namespace === namespace || r.targetNamespace === namespace)
    && (!kind || r.kind === kind)
    && (!q || [r.name, r.source, r.path].some(v => (v ?? '').toLowerCase().includes(q))))
}

export function rowKey(r: { kind: string; namespace: string; name: string }): string {
  return `${r.kind}/${r.namespace}/${r.name}`
}

export function objectPath(clusterId: string, r: { kind: string; namespace: string; name: string }): string {
  return `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/gitops/${encodeURIComponent(r.kind)}/${encodeURIComponent(r.namespace)}/${encodeURIComponent(r.name)}`
}

/** The repository without its scheme and `.git`, for a narrow column. */
export function shortSource(source: string | undefined): string {
  if (!source) return ''
  return source.replace(/^[a-z]+:\/\//, '').replace(/\.git$/, '')
}

/** Whether the controller is done with the action the drawer asked for. */
export function followDone(detail: GitOpsDetail, action: GitOpsAction, requestedAt: string | undefined): boolean {
  if (detail.row.tool === 'argocd') return action !== 'sync' || !detail.row.operating
  if (action === 'suspend' || !requestedAt) return true
  return detail.lastHandledReconcileAt === requestedAt
}

const READ_ERRORS = new Set(['forbidden', 'not_found', 'auth_failed', 'unreachable', 'config'])
const ACTION_ERRORS = new Set(['not_allowed', 'busy', 'conflict', ...READ_ERRORS])

/** The translated key of a read failure. */
export function readErrorKey(code: string | null | undefined): string {
  return READ_ERRORS.has(code ?? '') ? (code as string) : 'unreachable'
}

/** The translated key of an action failure. */
export function actionErrorKey(code: string | null | undefined): string {
  return ACTION_ERRORS.has(code ?? '') ? (code as string) : 'unreachable'
}
