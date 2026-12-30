import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'

/**
 * The sessions and the journal of a cluster's kubectl relay are for its
 * administrators (k8s.manage on the cluster), in the cluster's own tenant.
 */
export async function requireRelayAdmin(id: string): Promise<
  | { ok: true; tenantId: string; cluster: { name: string; relayEnabled: boolean; relayRetentionDays: number }; response?: undefined }
  | { ok: false; response: Response; tenantId?: undefined; cluster?: undefined }
> {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return { ok: false, response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { ok: false, response: tenant.response }
  const cluster = await prisma.kubernetesCluster.findFirst({
    where: { id, tenantId: tenant.tenantId }, select: { name: true, relayEnabled: true, relayRetentionDays: true },
  })
  if (!cluster) return { ok: false, response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return { ok: true, tenantId: tenant.tenantId, cluster }
}

/** A page number and size from the query, bounded. */
export function pageOf(url: URL): { page: number; pageSize: number } {
  const page = Number.parseInt(url.searchParams.get('page') ?? '0', 10)
  const pageSize = Number.parseInt(url.searchParams.get('pageSize') ?? '25', 10)
  return { page: Number.isFinite(page) && page >= 0 ? page : 0, pageSize: Number.isFinite(pageSize) ? pageSize : 25 }
}
