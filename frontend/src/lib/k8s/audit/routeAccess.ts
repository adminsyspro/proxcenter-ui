import { NextResponse } from 'next/server'
import { requireFeature } from '@/lib/auth/requireEnterprise'
import { Features } from '@/lib/license/features'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'

/** Compliance and Kubernetes licensed, admin.compliance, the tenant resolved. */
export async function requireK8sCompliance(): Promise<{ ok: true; tenantId: string; response?: undefined } | { ok: false; response: Response; tenantId?: undefined }> {
  for (const feature of [Features.COMPLIANCE, Features.KUBERNETES]) {
    const unlicensed = await requireFeature(feature)
    if (unlicensed) return { ok: false, response: unlicensed }
  }
  const denied = await checkPermission(PERMISSIONS.ADMIN_COMPLIANCE)
  if (denied) return { ok: false, response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { ok: false, response: tenant.response }
  return { ok: true, tenantId: tenant.tenantId }
}

/** The same, and the tenant's cluster. */
export async function requireAuditedCluster(clusterId: string): Promise<
  | { ok: true; tenantId: string; cluster: { id: string; name: string }; input: BuildKubeClientInput; response?: undefined }
  | { ok: false; response: Response; tenantId?: undefined; cluster?: undefined; input?: undefined }
> {
  const access = await requireK8sCompliance()
  if (!access.ok) return { ok: false, response: access.response }
  const found = await getClusterWithCredential(access.tenantId, clusterId)
  if (!found) return { ok: false, response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return {
    ok: true,
    tenantId: access.tenantId,
    cluster: { id: clusterId, name: found.row.name },
    input: credToInput({ clusterId, credentialVersion: found.row.credentialVersion, cred: found.credential }),
  }
}
