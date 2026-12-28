/**
 * Audit of what a portal user does through the broker (roadmap#285). The row
 * has no ProxCenter user: userEmail names the VdiUser (journalName), ipAddress and userAgent
 * are the portal's signed claims, source is 'vdi-portal', and details always
 * carry { vdiUserId, portalId, realmId }.
 */
import type { VdiUser } from '@prisma/client'

import { audit } from '@/lib/audit'
import type { AuditAction, AuditStatus } from '@/lib/audit'

import { journalName } from '../principal'

import type { BrokerCall } from './guard'

export type VdiPortalAuditEntry = {
  action: AuditAction
  status?: AuditStatus
  resourceType?: string
  resourceId?: string
  resourceName?: string
  details?: Record<string, unknown>
  /** Tenant of the row when there is no VdiUser (a failed sign-in: the realm's). */
  tenantId?: string
}

export async function auditVdiPortal(entry: VdiPortalAuditEntry, call: BrokerCall, vdiUser: VdiUser | null): Promise<void> {
  const realmId = vdiUser?.realmId ?? call.usr?.realm
  await audit({
    action: entry.action,
    category: 'vdi',
    status: entry.status,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    resourceName: entry.resourceName,
    // The identity fields come last: a caller cannot overwrite who acted.
    details: {
      ...entry.details,
      ...(vdiUser ? { vdiUserId: vdiUser.id } : {}),
      portalId: call.portalId,
      ...(realmId ? { realmId } : {}),
    },
    userEmail: vdiUser ? journalName(vdiUser) : undefined,
    ipAddress: call.ip,
    userAgent: call.ua,
    tenantId: vdiUser?.tenantId ?? entry.tenantId ?? 'default',
    source: 'vdi-portal',
  })
}
