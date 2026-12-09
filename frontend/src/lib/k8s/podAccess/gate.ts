import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import type { SanitizedCredential } from '@/lib/k8s/types'
import { isPodAccessEnabled } from './settings'

export type PodAccess =
  | { ok: true; tenantId: string; clusterId: string; clusterName: string; credential: SanitizedCredential; input: BuildKubeClientInput; response?: undefined }
  | { ok: false; response: Response; tenantId?: undefined; clusterId?: undefined; clusterName?: undefined; credential?: undefined; input?: undefined }

/** k8s.exec, the platform switch, then the tenant's cluster: what the terminal and the files need. */
export async function requirePodAccess(id: string): Promise<PodAccess> {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_EXEC, id)
  if (denied) return { ok: false, response: denied }
  if (!(await isPodAccessEnabled())) return { ok: false, response: NextResponse.json({ error: 'pod_access_disabled' }, { status: 403 }) }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { ok: false, response: tenant.response }
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return { ok: false, response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return {
    ok: true,
    tenantId: tenant.tenantId,
    clusterId: id,
    clusterName: found.row.name,
    credential: found.credential,
    input: credToInput({ clusterId: id, credentialVersion: found.row.credentialVersion, cred: found.credential }),
  }
}
