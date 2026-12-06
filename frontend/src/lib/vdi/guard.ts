/**
 * Gate of the VDI routes (roadmap#285), Enterprise (`vdi`).
 *
 * Order matters: a session (API tokens are not admitted in lot 1), then the
 * licence, fail-closed, before any right or row is read, then the right
 * (vdi.manage). What a caller then reaches is bounded by its current tenant: a pool of another tenant answers
 * 404 with a bare code, never a name.
 */
import { NextResponse } from "next/server"

import { getPrincipal, rejectionToResponse } from "@/lib/auth/principal"
import { hasServerFeature } from "@/lib/auth/requireEnterprise"
import { prisma } from "@/lib/db/prisma"
import { Features } from "@/lib/license/features"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { getCurrentTenantId } from "@/lib/tenant"

/** The admin calling the route: its ProxCenter user id and current tenant. */
export type VdiUser = { id: string; tenantId: string }

export type VdiAccess = { denied: Response; user?: undefined } | { denied: null; user: VdiUser }

export function vdiCode(code: string, status: number): NextResponse {
  return NextResponse.json({ error: code }, { status })
}

async function vdiAccess(permission: string): Promise<VdiAccess> {
  const result = await getPrincipal()
  if (!result.ok) return { denied: rejectionToResponse(result.rejection) }
  const principal = result.principal
  if (!principal) return { denied: vdiCode("not_authenticated", 401) }
  if (principal.kind === "token" || !principal.userId) return { denied: vdiCode("session_only", 403) }
  if (!(await hasServerFeature(Features.VDI))) return { denied: vdiCode("feature_required", 403) }

  const denied = await checkPermission(permission)
  if (denied) return { denied }

  let tenantId: string
  try {
    tenantId = await getCurrentTenantId()
  } catch {
    return { denied: vdiCode("forbidden", 403) }
  }
  return { denied: null, user: { id: principal.userId, tenantId } }
}

/** Pools, desktops, entitlements, sessions: vdi.manage. */
export function requireVdiManage(): Promise<VdiAccess> {
  return vdiAccess(PERMISSIONS.VDI_MANAGE)
}

/** A pool of the caller's tenant, or a bare 404. */
export async function loadManagedPool(user: VdiUser, poolId: string) {
  const pool = await prisma.vdiPool.findFirst({ where: { id: poolId, tenantId: user.tenantId } })
  return pool ? { pool, denied: null } : { pool: null, denied: vdiCode("not_found", 404) }
}
