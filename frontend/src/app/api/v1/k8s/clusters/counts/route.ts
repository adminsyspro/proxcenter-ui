import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { inPerimeter, k8sClusterPerimeter, requireK8sPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { listClusters, getClusterWithCredential } from '@/lib/k8s/repository'
import { fetchCounts } from '@/lib/k8s/orchestrator'

/** A cluster known to be down is not asked: the tree would wait on its timeout for nothing. */
const DOWN = new Set(['unreachable', 'auth_failed'])

/**
 * Nodes and pods of every cluster of the tenant, for the inventory tree's
 * header. Two one-item lists per answering cluster, kept a minute.
 */
export async function GET() {
  const denied = await requireK8sPermission(PERMISSIONS.K8S_VIEW)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response

  const perimeter = await k8sClusterPerimeter(PERMISSIONS.K8S_VIEW)
  if ('response' in perimeter) return perimeter.response
  const clusters: Array<{ id: string; healthState?: string }> = (await listClusters(tenant.tenantId)).filter((c: { id: string }) => inPerimeter(perimeter, c.id))
  const entries = await Promise.all(clusters.map(async c => {
    const unknown = { nodes: null, pods: null }
    if (c.healthState && DOWN.has(c.healthState)) return [c.id, unknown] as const
    const found = await getClusterWithCredential(tenant.tenantId, c.id)
    if (!found) return [c.id, unknown] as const
    return [c.id, await fetchCounts({ clusterId: c.id, credentialVersion: found.row.credentialVersion, cred: found.credential })] as const
  }))
  return NextResponse.json({ counts: Object.fromEntries(entries) }, { status: 200 })
}
