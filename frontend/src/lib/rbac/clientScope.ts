/**
 * Client-side mirror of the server's scope matching, over the grant details
 * `/api/v1/rbac/effective` returns (issue #921).
 *
 * Kept dependency-free (no prisma / server imports) so the RBAC context can
 * answer "may this user do X on THIS storage" without a round trip per
 * resource: a storage browser lists many storages and must hide the write
 * controls on the ones the route would refuse.
 *
 * Only infrastructure-shaped resources are matched here (connection, node,
 * vm, storage). Tag and pool grants need the guest's metadata, which the
 * server resolves at access time, so they never match a resource on the
 * client: callers gating a guest action keep using the flat `hasPermission`.
 */

import { SENSITIVE_NIC_PERMISSIONS } from './nicPermissions'

export type GrantDetail = {
  name: string
  scope_type: string
  scope_target?: string | null
}

export type ClientResourceType = 'connection' | 'node' | 'vm' | 'storage' | 'pbs' | 'k8sCluster' | 'k8sTenant'

/** Same hierarchy as the server: a parent right covers its ordinary children. */
function nameCovers(granted: string, requested: string): boolean {
  if (granted === requested) return true
  if ((SENSITIVE_NIC_PERMISSIONS as readonly string[]).includes(requested)) return false
  return requested.startsWith(`${granted}.`) && granted.split('.').length >= 2
}

export function grantCoversResource(
  grant: Pick<GrantDetail, 'scope_type' | 'scope_target'>,
  resourceType: ClientResourceType,
  resourceId: string,
): boolean {
  const target = grant.scope_target ?? null
  // Kubernetes, as the server matches it: the tenant needs a global grant, a
  // cluster a global grant or a grant on that cluster, and nothing else.
  if (resourceType === 'k8sTenant') return grant.scope_type === 'global'
  if (resourceType === 'k8sCluster') {
    return grant.scope_type === 'global' || (grant.scope_type === 'k8s_cluster' && !!target && (resourceId === target || resourceId.startsWith(`${target}:`)))
  }
  switch (grant.scope_type) {
    case 'global':
      return true
    case 'connection':
      return !!target && (resourceId === target || resourceId.startsWith(`${target}:`))
    case 'node':
      // A storage id has a node id's shape: a node grant never opens one (#921).
      return resourceType !== 'storage' && !!target && (resourceId === target || resourceId.startsWith(`${target}:`))
    case 'vm':
      return resourceType === 'vm' && !!target && resourceId === target
    case 'storage':
      return resourceType === 'storage' && !!target && resourceId === target
    default:
      return false
  }
}

/**
 * True when at least one grant carries `permission` (or a parent of it) on a
 * scope covering the resource.
 */
export function hasGrantOn(
  grants: readonly GrantDetail[] | null | undefined,
  permission: string,
  resourceType: ClientResourceType,
  resourceId: string,
): boolean {
  if (!grants || !resourceId) return false
  return grants.some(g => nameCovers(g.name, permission) && grantCoversResource(g, resourceType, resourceId))
}

/**
 * True when `permission` (or a parent of it) is held over the whole tenant, not
 * only on some resource of it: the mirror of holdsBroadPermission without a
 * perimeter, for the pages whose routes ask for that.
 */
export function hasGlobalGrant(grants: readonly GrantDetail[] | null | undefined, permission: string): boolean {
  return !!grants?.some(g => g.scope_type === 'global' && nameCovers(g.name, permission))
}

/** `connectionId:storageId`, the resource id the storage routes judge on. */
export function storageResourceId(connId: string, storage: string): string {
  return `${connId}:${storage}`
}
