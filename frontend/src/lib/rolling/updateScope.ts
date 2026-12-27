// Whether the caller reaches one rolling update: it runs on a whole cluster,
// one of the caller's tenant on which it holds `permission`. The orchestrator
// keeps the updates fleet-wide, so its routes ask here.

import { connectionReach } from '@/lib/rbac/connectionReach'
import { getCurrentTenantId, getTenantConnectionIds } from '@/lib/tenant'
import { DEFAULT_TENANT_ID } from '@/lib/tenant/constants'

export async function mayReachRollingUpdate(update: { connection_id?: string } | null | undefined, permission: string): Promise<boolean> {
  const reach = await connectionReach(permission)
  // A row naming no cluster is the provider's, as in the list.
  if (!update?.connection_id) return reach.all && (await getCurrentTenantId()) === DEFAULT_TENANT_ID

  return reach.has(update.connection_id) && (await getTenantConnectionIds()).has(update.connection_id)
}
