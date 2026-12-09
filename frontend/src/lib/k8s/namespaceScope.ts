// The guard of the Kubernetes routes a project member may use, and the test a
// route then applies to each namespace it reads or writes.

import { requireFeature } from '@/lib/auth/requireEnterprise'
import { getPrincipal } from '@/lib/auth/principal'
import { kubernetesNamespaceScope, type KubernetesNamespaceScope } from '@/lib/rbac'
import { Features } from '@/lib/license/features'
import { requireK8sClusterPermission } from './requireK8sPermission'

/**
 * The permission on the whole cluster (scope `{ all: true }`), else the
 * namespaces of the caller's projects of that cluster where it holds the
 * permission. Refused as `requireK8sClusterPermission` refuses when the caller
 * is in no such project, and always for a token or a session that must enroll
 * 2FA first (their refusal stands as it is). The route then keeps to `scope`.
 * Anything that fails on the way to the projects keeps the refusal.
 */
export async function requireK8sNamespaceScope(
  permission: string,
  clusterId: string,
): Promise<{ scope: KubernetesNamespaceScope; response?: undefined } | { scope?: undefined; response: Response }> {
  const denied = await requireK8sClusterPermission(permission, clusterId)
  if (!denied) return { scope: { all: true } }
  if (denied.status !== 403) return { response: denied }
  try {
    const result = await getPrincipal()
    const principal = result.ok ? result.principal : null
    if (!principal || principal.kind !== 'session' || !principal.userId || principal.mustEnroll2fa) return { response: denied }
    const scope = await kubernetesNamespaceScope(principal, permission, clusterId)
    if (!scope.all && scope.projects.length === 0) return { response: denied }
    // The refusal above may have been the licence's: a project never stands in for it.
    const unlicensed = await requireFeature(Features.KUBERNETES)
    if (unlicensed) return { response: unlicensed }
    return { scope }
  } catch {
    return { response: denied }
  }
}

/** Whether a namespace is inside a namespace scope. */
export function namespaceInScope(scope: KubernetesNamespaceScope, namespace: string | null | undefined): boolean {
  return scope.all || (!!namespace && scope.namespaces.has(namespace))
}
