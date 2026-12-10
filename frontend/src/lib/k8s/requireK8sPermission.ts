import { NextResponse } from 'next/server'
import { requireFeature } from '@/lib/auth/requireEnterprise'
import { getPrincipal, rejectionToResponse } from '@/lib/auth/principal'
import { checkPermission, kubernetesClusterPerimeter, type KubernetesClusterPerimeter } from '@/lib/rbac'
import { Features } from '@/lib/license/features'

/**
 * Guard of the Kubernetes routes that list or count clusters: the feature is
 * Enterprise only (403 on any other edition, super-admins included, and when
 * the orchestrator cannot tell the edition), then the permission held
 * globally or on at least one cluster. Such a route then keeps only the
 * clusters of `k8sClusterPerimeter`.
 */
export async function requireK8sPermission(permission: string): Promise<Response | null> {
  const unlicensed = await requireFeature(Features.KUBERNETES)
  if (unlicensed) return unlicensed
  return checkPermission(permission, 'global')
}

/** Guard of a route on one cluster: the permission globally or on that cluster (`k8s_cluster` scope). */
export async function requireK8sClusterPermission(permission: string, clusterId: string): Promise<Response | null> {
  const unlicensed = await requireFeature(Features.KUBERNETES)
  if (unlicensed) return unlicensed
  return checkPermission(permission, 'k8sCluster', clusterId)
}

/**
 * Guard of a Kubernetes route over the whole tenant (settings, cluster registration,
 * provisioning): a global grant only, a cluster scope never stands in for it.
 */
export async function requireK8sTenantPermission(permission: string): Promise<Response | null> {
  const unlicensed = await requireFeature(Features.KUBERNETES)
  if (unlicensed) return unlicensed
  return checkPermission(permission, 'k8sTenant', 'tenant')
}

/**
 * Guard of the registries, tenant-wide objects a cluster uses: reading them
 * (k8s.view) is open to whoever views at least one whole cluster, the explorer
 * offers them for its pull secrets; a project member, who views namespaces
 * only, is not. Anything else needs a global grant.
 */
export async function requireK8sSharedPermission(permission: string): Promise<Response | null> {
  if (permission !== 'k8s.view') return requireK8sTenantPermission(permission)
  const denied = await requireK8sPermission(permission)
  if (denied) return denied
  const perimeter = await k8sClusterPerimeter(permission)
  if ('response' in perimeter) return perimeter.response
  if (perimeter.all || perimeter.clusters.size > 0) return null
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
}

/**
 * The clusters the caller holds `permission` on, to filter a list; the refusal
 * when the caller cannot be resolved (fail closed). `projects`: also the
 * clusters of its projects, for a list that only names clusters.
 */
export async function k8sClusterPerimeter(permission: string, opts: { projects?: boolean } = {}): Promise<KubernetesClusterPerimeter | { response: Response }> {
  const result = await getPrincipal()
  if (!result.ok || !result.principal) return { response: rejectionToResponse(result.rejection!) }
  return kubernetesClusterPerimeter(result.principal, permission, undefined, opts)
}

/** Whether a cluster id is inside a perimeter. */
export function inPerimeter(perimeter: KubernetesClusterPerimeter, clusterId: string): boolean {
  return perimeter.all || perimeter.clusters.has(clusterId)
}
