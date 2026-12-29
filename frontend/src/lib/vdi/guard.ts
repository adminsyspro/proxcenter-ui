/**
 * Gate of the VDI routes (roadmap#285), an option of the licence (`vdi`).
 *
 * Order matters: a session (API tokens are not admitted in lot 1), then the
 * licence, fail-closed, before any right or row is read, then the right
 * (vdi.manage, over the whole tenant). What a caller then reaches is bounded by
 * its current tenant: a pool of another tenant answers 404 with a bare code,
 * never a name.
 */
import { NextResponse } from "next/server"

import { getPrincipal, rejectionToResponse } from "@/lib/auth/principal"
import { hasServerFeature } from "@/lib/auth/requireEnterprise"
import { resolveVmMeta } from "@/lib/cache/vmMetaCache"
import { prisma } from "@/lib/db/prisma"
import { Features } from "@/lib/license/features"
import { buildVmResourceId, checkPermission, filterVmsByPermission, holdsBroadPermission, PERMISSIONS } from "@/lib/rbac"
import { getCurrentTenantId } from "@/lib/tenant"

/** The admin calling the route: its ProxCenter user id and current tenant. */
export type VdiUser = { id: string; tenantId: string }

export type VdiAccess = { denied: Response; user?: undefined } | { denied: null; user: VdiUser }

export function vdiCode(code: string, status: number): NextResponse {
  return NextResponse.json({ error: code }, { status })
}

/**
 * Every VDI admin route: vdi.manage over the whole tenant. Pools, desktops,
 * entitlements, sessions, realms and portals are the tenant's, not those of a
 * connection, a node or a VM: a narrower grant administers none of them. The
 * right itself is checked first, so that a caller without it gets the refusal
 * of any other route.
 */
export async function requireVdiManage(): Promise<VdiAccess> {
  const result = await getPrincipal()
  if (!result.ok) return { denied: rejectionToResponse(result.rejection) }
  const principal = result.principal
  if (!principal) return { denied: vdiCode("not_authenticated", 401) }
  if (principal.kind === "token" || !principal.userId) return { denied: vdiCode("session_only", 403) }
  if (!(await hasServerFeature(Features.VDI))) return { denied: vdiCode("feature_required", 403) }

  const denied = await checkPermission(PERMISSIONS.VDI_MANAGE)
  if (denied) return { denied }

  let tenantId: string
  try {
    tenantId = await getCurrentTenantId()
  } catch {
    return { denied: vdiCode("forbidden", 403) }
  }
  if (!(await holdsBroadPermission(principal.userId, tenantId, PERMISSIONS.VDI_MANAGE, null))) return { denied: vdiCode("whole_tenant_required", 403) }
  return { denied: null, user: { id: principal.userId, tenantId } }
}

/** Does the caller hold `permission` on this very VM, by any scope that covers it? For the rights a VDI action needs besides vdi.manage. */
export async function holdsOnVm(user: VdiUser, vm: { connectionId: string; node: string; vmid: number }, permission: string): Promise<boolean> {
  const { connectionId, node } = vm
  const vmid = String(vm.vmid)
  const meta = resolveVmMeta(buildVmResourceId(connectionId, node, "qemu", vmid), user.tenantId)
  const asked = [{ connId: connectionId, node, type: "qemu", vmid, tags: meta?.tags, pool: meta?.pool }]
  return (await filterVmsByPermission(user.id, asked, permission, user.tenantId)).length > 0
}

/** A pool of the caller's tenant, or a bare 404. */
export async function loadManagedPool(user: VdiUser, poolId: string) {
  const pool = await prisma.vdiPool.findFirst({ where: { id: poolId, tenantId: user.tenantId } })
  return pool ? { pool, denied: null } : { pool: null, denied: vdiCode("not_found", 404) }
}
