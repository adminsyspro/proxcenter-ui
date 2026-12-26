export const dynamic = "force-dynamic"
import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth/config"
import { withAccountLock } from "@/lib/auth/accountLock"
import { isUserSuperAdmin } from "@/lib/rbac"
import { userHasAccessToTenant } from "@/lib/tenant"
import { audit } from "@/lib/audit"
import { prisma } from "@/lib/db/prisma"
import { invalidateInventoryCache } from "@/lib/cache/inventoryCache"
import { invalidateNodeIpCache } from "@/lib/cache/nodeIpCache"
import { invalidateConnectionCache } from "@/lib/connections/getConnection"
import { withAudit } from "@/lib/audit/withAudit"

// POST /api/v1/auth/switch-tenant
// Switches the user's active tenant by updating the JWT cookie.
// The actual JWT update happens on next session refresh — this endpoint
// validates the switch and updates the user_tenants default.
async function handlePost(req: NextRequest) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const body = await req.json()
  const { tenantId } = body

  if (!tenantId) {
    return NextResponse.json({ error: "tenantId is required" }, { status: 400 })
  }

  // Verify user has access to the target tenant
  if (!(await userHasAccessToTenant(session.user.id, tenantId))) {
    return NextResponse.json({ error: "Access denied to this tenant" }, { status: 403 })
  }

  // Verify tenant is enabled
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { id: true, name: true, enabled: true },
  })
  if (!tenant || !tenant.enabled) {
    return NextResponse.json({ error: "Tenant not found or disabled" }, { status: 404 })
  }

  // Update the user's default tenant: mark this one, clear any other default,
  // in one step so a failure can't leave a user with zero or two of them.
  //
  // A super admin sees every tenant in the switcher (cross-tenant access by
  // design) but only has a user_tenants row for the tenants created while they
  // were already super admin: theirs is created here, or the switch would leave
  // no default and silently fall back to `default`. Anybody else needs the row:
  // it may have been removed since the access check above, and is not given back.
  const userId = session.user.id
  const switched = await withAccountLock(userId, async tx => {
    const { count } = await tx.userTenant.updateMany({ where: { userId, tenantId }, data: { isDefault: true } })
    if (count === 0) {
      if (!(await isUserSuperAdmin(userId, tx))) return false
      await tx.userTenant.create({ data: { userId, tenantId, isDefault: true, joinedAt: new Date() } })
    }
    await tx.userTenant.updateMany({ where: { userId, tenantId: { not: tenantId } }, data: { isDefault: false } })
    return true
  })
  if (!switched) {
    return NextResponse.json({ error: "Access denied to this tenant" }, { status: 403 })
  }

  // Invalidate all server-side caches to prevent data leaks between tenants
  invalidateInventoryCache()
  invalidateNodeIpCache()
  invalidateConnectionCache()

  await audit({
    action: "tenant.switch",
    category: "auth",
    userId: session.user.id,
    userEmail: session.user.email,
    resourceType: "tenant",
    resourceId: tenantId,
    resourceName: tenant.name,
    status: "success",
  })

  // The client should trigger a session refresh (signIn again or update session)
  // to get the new tenantId in the JWT
  return NextResponse.json({
    success: true,
    tenantId,
    tenantName: tenant.name,
    message: "Tenant switched. Please refresh the page to apply.",
  })
}

export const POST = withAudit({ category: "auth", resourceType: "switch_tenant" }, handlePost)
