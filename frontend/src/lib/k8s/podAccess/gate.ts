import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { namespaceInScope, requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import type { SanitizedCredential } from '@/lib/k8s/types'
import { isPodAccessEnabled } from './settings'

export type PodAccess =
  | { ok: true; tenantId: string; clusterId: string; clusterName: string; credential: SanitizedCredential; input: BuildKubeClientInput; response?: undefined }
  | { ok: false; response: Response; tenantId?: undefined; clusterId?: undefined; clusterName?: undefined; credential?: undefined; input?: undefined }

/**
 * k8s.exec on the cluster or in the project holding `namespace`, the platform
 * switch, then the tenant's cluster: what the terminal and the files need.
 */
export async function requirePodAccess(id: string, namespace: string): Promise<PodAccess> {
  const access = await requireK8sNamespaceScope(PERMISSIONS.K8S_EXEC, id)
  if (access.response) return { ok: false, response: access.response }
  if (!namespaceInScope(access.scope, namespace)) {
    return { ok: false, response: NextResponse.json({ error: `Permission denied: ${PERMISSIONS.K8S_EXEC}` }, { status: 403 }) }
  }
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
