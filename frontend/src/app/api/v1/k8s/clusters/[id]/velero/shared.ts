// What the Velero routes of a cluster share: who may call them, the cluster
// and its client, whether ProxCenter's Velero runs there, and the checks of
// the names and namespaces a request carries.

import { NextResponse } from 'next/server'
import { checkPermission } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { detectVelero } from '@/lib/k8s/velero/ops'
import type { K8sErrorCode } from '@/lib/k8s/server/errors'

export const NO_STORE = { 'Cache-Control': 'no-store' }

/** A Kubernetes name: DNS label (RFC 1123), as a namespace and a Velero object need. */
const LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
export const validName = (v: unknown): v is string => typeof v === 'string' && LABEL.test(v)

export const RETENTION_DAYS_MIN = 1
export const RETENTION_DAYS_MAX = 365
export const DEFAULT_RETENTION_DAYS = 30
export const validRetentionDays = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= RETENTION_DAYS_MIN && (v as number) <= RETENTION_DAYS_MAX

/** A name ProxCenter gives a backup or a restore: prefix, UTC time and 4 random characters, "pxc-20261211-090000-k3x9". */
export function stampedName(prefix: string, at = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const tail = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
  return `${prefix}-${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}-${tail}`
}

/** Namespaces a restore never writes into: Velero's own and the system's. */
export const reservedNamespace = (n: string) => n === 'velero' || n.startsWith('kube-')

/** The namespaces of a request, when every one is a name the cluster has. */
export function namespacesOf(v: unknown, existing: string[]): string[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > 100) return null
  const names = [...new Set(v)]
  return names.every(n => validName(n) && existing.includes(n)) ? (names as string[]) : null
}

type Access = { tenantId: string; clusterId: string; clusterName: string; found: NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>; input: ReturnType<typeof credToInput> }

/**
 * The cluster a Velero route acts on, once the caller holds `clusterPermission`
 * on the whole cluster and every one of `permissions`. Flat on purpose:
 * tsconfig runs without strict, where a union on `denied` does not narrow.
 */
export async function veleroAccess(id: string, clusterPermission: string, permissions: string[]): Promise<{ denied?: Response; access?: Access }> {
  const denied = await requireK8sClusterPermission(clusterPermission, id)
  if (denied) return { denied }
  for (const p of permissions) {
    const refused = await checkPermission(p)
    if (refused) return { denied: refused }
  }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { denied: tenant.response }
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return { denied: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  const input = credToInput({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential })
  return { access: { tenantId: tenant.tenantId, clusterId: id, clusterName: found.row.name, found, input } }
}

/** A write needs ProxCenter's Velero running in the cluster: never one installed elsewhere. */
export async function requireOurVelero(input: Access['input']): Promise<Response | null> {
  const d = await detectVelero(input)
  if (!d.ok) return NextResponse.json({ error: 'cluster_unreachable' }, { status: 502 })
  if (d.value!.present === 'foreign') return NextResponse.json({ error: 'velero_foreign' }, { status: 409 })
  if (d.value!.present === 'absent') return NextResponse.json({ error: 'velero_absent' }, { status: 409 })
  return null
}

/** The answer to a Kubernetes write that failed: a name taken is not an unreachable cluster. */
export function writeFailure(code: K8sErrorCode | undefined): Response {
  if (code === 'conflict') return NextResponse.json({ error: 'already_exists' }, { status: 409 })
  if (code === 'forbidden') return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  return NextResponse.json({ error: 'cluster_unreachable', code }, { status: 502 })
}
