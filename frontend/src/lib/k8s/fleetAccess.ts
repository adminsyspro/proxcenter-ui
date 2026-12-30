// The clusters a fleet route may read: the caller's tenant's it may view, with their names.
import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { inPerimeter, k8sClusterPerimeter, requireK8sPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { listClusters } from '@/lib/k8s/repository'

export async function tenantClusters(): Promise<{ ok: true; ids: string[]; names: Map<string, string>; response?: undefined } | { ok: false; response: Response; ids?: undefined; names?: undefined }> {
  const denied = await requireK8sPermission(PERMISSIONS.K8S_VIEW)
  if (denied) return { ok: false, response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { ok: false, response: tenant.response }
  const perimeter = await k8sClusterPerimeter(PERMISSIONS.K8S_VIEW)
  if ('response' in perimeter) return { ok: false, response: perimeter.response }
  // The fleet of the clusters the caller may view: all of the tenant's, or those of its cluster grants.
  const clusters: Array<{ id: string; name: string }> = (await listClusters(tenant.tenantId)).filter((c: { id: string }) => inPerimeter(perimeter, c.id))
  return { ok: true, ids: clusters.map(c => c.id), names: new Map(clusters.map(c => [c.id, c.name])) }
}

/** Rows of the tenant's clusters only (whatever the orchestrator answered), named. */
export function named<T extends { clusterId: string }>(rows: T[], names: Map<string, string>): Array<T & { clusterName: string }> {
  return rows.filter(r => names.has(r.clusterId)).map(r => ({ ...r, clusterName: names.get(r.clusterId)! }))
}

export const unavailable = () => NextResponse.json({ error: 'orchestrator_unavailable' }, { status: 502 })
