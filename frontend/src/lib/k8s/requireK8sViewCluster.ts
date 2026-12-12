import { NextResponse } from 'next/server'
import { PERMISSIONS, type KubernetesNamespaceScope } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import type { SanitizedCredential } from './types'

/**
 * k8s.view on the cluster, the tenant and the cluster's row. `projects`: a
 * route that keeps to `scope` also lets a project member in (see
 * requireK8sNamespaceScope); without it, a project member is refused.
 */
export async function requireK8sViewCluster(
  id: string,
  opts: { projects?: boolean } = {},
): Promise<
  | { ok: true; tenantId: string; cluster: any; credential: SanitizedCredential; scope: KubernetesNamespaceScope; response?: undefined }
  | { ok: false; tenantId?: undefined; cluster?: undefined; credential?: undefined; scope?: undefined; response: Response }
> {
  let scope: KubernetesNamespaceScope = { all: true }
  if (opts.projects) {
    const access = await requireK8sNamespaceScope(PERMISSIONS.K8S_VIEW, id)
    if (access.response) return { ok: false, response: access.response }
    scope = access.scope
  } else {
    const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_VIEW, id)
    if (denied) return { ok: false, response: denied }
  }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { ok: false, response: tenant.response }
  const found = await getClusterWithCredential(tenant.tenantId, id)
  if (!found) return { ok: false, response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return { ok: true, tenantId: tenant.tenantId, cluster: found.row, credential: found.credential, scope }
}
