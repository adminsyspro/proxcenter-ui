// Gates of the showback routes (roadmap#286): the licence (showback), the
// provider tenant (a vDC tenant never sees what the others cost), then
// reports.view to read, admin.settings to change the prices.
//
// Reading the costs of every tenant also needs admin.settings.view, which
// only a global grant gives: reports.view alone can be granted on one node or
// connection (the vDC usage history routes ask admin.settings for the same
// data). A session holds it itself. A token carries reports:read only, so its
// creator must hold both rights, at each call: the scope is creator-checked
// (reports.view) and the guard below asks the creator for admin.settings.view.
// A token restricted to some connections reads those only.
import { NextResponse } from 'next/server'

import type { Principal } from '@/lib/auth/principal'
import { requireFeature } from '@/lib/auth/requireEnterprise'
import { creatorStillHoldsPermission } from '@/lib/api-tokens/creatorCheck'
import { resolveVisibleConnectionIds } from '@/lib/api-tokens/scope'
import { Features } from '@/lib/license/features'
import { PERMISSIONS, checkPermission } from '@/lib/rbac'
import { requireProviderTenant } from '@/lib/tenant'

async function gate(permission: string): Promise<Response | null> {
  const unlicensed = await requireFeature(Features.SHOWBACK)
  if (unlicensed) return unlicensed
  const notProvider = await requireProviderTenant()
  if (notProvider) return notProvider
  return checkPermission(permission)
}

const forbidden = () => NextResponse.json({ error: 'Forbidden' }, { status: 403 })

export async function requireShowbackRead(principal: Principal | undefined): Promise<Response | null> {
  const denied = await gate(PERMISSIONS.REPORTS_VIEW)
  if (denied) return denied
  if (principal?.kind !== 'token') return checkPermission(PERMISSIONS.ADMIN_SETTINGS_VIEW)
  const creatorHolds = await creatorStillHoldsPermission({
    tokenId: principal.tokenId ?? '',
    tenantId: principal.tenantId,
    creatorUserId: principal.creatorUserId ?? null,
    serviceAccountId: principal.serviceAccountId ?? null,
    connectionIds: principal.connectionIds,
  }, PERMISSIONS.ADMIN_SETTINGS_VIEW).catch(() => false)
  return principal.tokenId && creatorHolds ? null : forbidden()
}

export const requireShowbackSettings = () => gate(PERMISSIONS.ADMIN_SETTINGS)

/**
 * The connections whose history a caller may value, null for all of it: a
 * session and an unrestricted token read everything, the history of a
 * connection deleted since included; a restricted token reads its perimeter.
 */
export async function visibleConnectionIds(principal: Principal | undefined): Promise<string[] | null> {
  if (principal?.kind !== 'token' || principal.connectionIds === null) return null
  return [...await resolveVisibleConnectionIds(principal)]
}
