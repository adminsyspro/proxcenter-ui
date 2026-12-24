// src/lib/connections/ownerPrisma.ts
//
// The session client (getSessionPrisma) sees the rows of the session's tenant
// only. The provider supervises the whole fleet, connections owned by an MSP
// tenant included, so a route that reads one connection through the session
// client answered it "Connection not found" on a cluster it can otherwise
// operate. These helpers pick the client instead.

import { prisma } from "@/lib/db/prisma"
import { checkPermission, type RbacResourceType } from "@/lib/rbac"
import { DEFAULT_TENANT_ID, getCurrentTenantId, getTenantPrisma } from "@/lib/tenant"

/**
 * The client to read or write one connection and its ManagedHost rows with:
 * the one of the tenant that owns it when the caller is the provider, the
 * caller's own otherwise.
 *
 * `permission` is checked on the connection itself before leaving the
 * provider tenant: a provider user whose grants name other connections keeps
 * the provider client, where a client-owned connection reads as not found
 * (same answer as getConnectionById). It does not replace the check of the
 * route, which still decides for the connections of the caller's own tenant.
 */
export async function getConnectionOwnerPrisma(
  connectionId: string,
  permission: string,
  resourceType: RbacResourceType = "connection",
) {
  const tenantId = await getCurrentTenantId()
  if (tenantId !== DEFAULT_TENANT_ID) return getTenantPrisma(tenantId)

  const owner = await prisma.connection.findUnique({ where: { id: connectionId }, select: { tenantId: true } })
  if (!owner || owner.tenantId === DEFAULT_TENANT_ID) return getTenantPrisma(tenantId)
  if (await checkPermission(permission, resourceType, connectionId)) return getTenantPrisma(tenantId)

  return getTenantPrisma(owner.tenantId)
}

/**
 * The client to list connections and hosts with: the whole fleet for the
 * provider, the caller's tenant otherwise. The caller filters the rows by its
 * grants (getCurrentRbacInfraScope), and only reads with it: a write through
 * the fleet client carries no tenant.
 */
export async function getFleetPrisma(): Promise<ReturnType<typeof getTenantPrisma>> {
  const tenantId = await getCurrentTenantId()

  return tenantId === DEFAULT_TENANT_ID
    ? (prisma as unknown as ReturnType<typeof getTenantPrisma>)
    : getTenantPrisma(tenantId)
}
