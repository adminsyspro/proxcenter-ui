// src/lib/alerts/ruleConnection.ts
// The connection of an alert rule, on creation and on update: one of the
// caller's tenant, filled in when the tenant has a single one.

import { NextResponse } from 'next/server'

import { PERMISSIONS } from '@/lib/rbac'
import { connectionReach } from '@/lib/rbac/connectionReach'
import { DEFAULT_TENANT_ID, getSessionPrisma, getTenantConnectionIds } from '@/lib/tenant'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'

/**
 * The PVE connections of a tenant: alert rules react to PVE tasks/events, so
 * PBS bindings are left out. An MSP tenant owns its connections (the session
 * client sees those only), an IaaS tenant slices provider clusters via vDCs.
 */
async function tenantPveConnectionIds(tenantId: string): Promise<string[]> {
  const infra = await getTenantInfrastructureScope(tenantId)
  if (infra.kind === 'iaas') return [...infra.vdcScope.connectionIds]
  if (infra.kind !== 'msp') return []
  const prisma = await getSessionPrisma()
  const owned = await prisma.connection.findMany({ where: { type: 'pve' }, select: { id: true } })
  return owned.map((c: { id: string }) => c.id)
}

type RuleBody = Record<string, any>

/**
 * Sets body.connection_id (the caller's, else the one the rule has, else the
 * only one of the tenant, whose rule form has no picker) and checks that the
 * tenant reaches it. Returns the refusal, or null to proceed. The provider may
 * leave a rule without connection (fleet-wide), and keep one since deleted.
 * Either way the caller holds alerts.manage on what the rule watches.
 */
export async function resolveRuleConnection(
  body: RuleBody,
  tenantId: string,
  storedConnectionId?: string,
): Promise<NextResponse | null> {
  const refused = await resolveTenantRuleConnection(body, tenantId, storedConnectionId)
  if (refused) return refused
  if (await isRuleReached(body.connection_id)) return null

  return NextResponse.json({ error: 'This rule needs alerts.manage on its cluster, or on every cluster when it names none' }, { status: 403 })
}

/** Whether the caller holds alerts.manage on the cluster of a rule, on all of them for a rule that names none. */
export async function isRuleReached(connectionId: unknown): Promise<boolean> {
  const reach = await connectionReach(PERMISSIONS.ALERTS_MANAGE)
  return reach.all || reach.has(connectionId)
}

async function resolveTenantRuleConnection(
  body: RuleBody,
  tenantId: string,
  storedConnectionId?: string,
): Promise<NextResponse | null> {
  const isProvider = tenantId === DEFAULT_TENANT_ID

  if (!body.connection_id && storedConnectionId) body.connection_id = storedConnectionId

  if (!body.connection_id) {
    if (isProvider) return null
    const pveIds = await tenantPveConnectionIds(tenantId)
    if (pveIds.length !== 1) {
      return NextResponse.json(
        { error: pveIds.length === 0 ? 'No cluster available in your scope' : 'Multiple clusters in scope; please specify connection_id explicitly' },
        { status: 400 }
      )
    }
    body.connection_id = pveIds[0]
  }

  if (isProvider && body.connection_id === storedConnectionId) return null
  if ((await getTenantConnectionIds()).has(body.connection_id)) return null

  return NextResponse.json({ error: 'Connection not found or not owned by current tenant' }, { status: 403 })
}
