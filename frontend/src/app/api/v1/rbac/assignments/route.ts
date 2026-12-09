export const dynamic = "force-dynamic"
// src/app/api/v1/rbac/assignments/route.ts
import { NextResponse } from "next/server"

import { nanoid } from "nanoid"

import { authorizeAdminRead, authorizeAdminWrite, ownRolesError } from "@/lib/auth/actingUser"
import { prisma } from "@/lib/db/prisma"
import { audit } from "@/lib/audit"
import { isUserSuperAdmin, PERMISSIONS, PROTECTED_ROLE_IDS } from "@/lib/rbac"
import { guardRoleAssignment } from "@/lib/rbac/assignmentGuards"
import { canReadRoleAssignments } from "@/lib/rbac/assignmentReadAccess"
import { isServiceDeskManaged } from "@/lib/rbac/serviceDesk"
import { kubernetesClusterTargetError, validateAssignmentScope } from "@/lib/rbac/scope-validation"
import { userRightsChanged } from "@/lib/k8s/userAccess/hooks"
import { DEFAULT_TENANT_ID, getCurrentTenantId } from "@/lib/tenant"
import { demoResponse } from "@/lib/demo/demo-api"
import { withAudit } from "@/lib/audit/withAudit"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"

// GET /api/v1/rbac/assignments - Liste toutes les assignations
async function handleGet(req: Request) {
  const demo = demoResponse(req)
  if (demo) return demo

  try {
    const reader = await authorizeAdminRead(PERMISSIONS.ADMIN_RBAC_VIEW)
    if (reader.denied) return reader.denied

    const tenantId = await getCurrentTenantId()
    const url = new URL(req.url)
    const userIdFilter = url.searchParams.get("user_id")
    const roleIdFilter = url.searchParams.get("role_id")

    // Without admin.users or admin.rbac (or their .view), the caller's own
    // assignments only (roadmap#223). A token reached this line through
    // admin.rbac.view, a session through its sign-in only.
    const selfId = reader.userId
    const readsAll = !selfId || (await canReadRoleAssignments(selfId, tenantId))
    if (!readsAll && userIdFilter && userIdFilter !== selfId) {
      return NextResponse.json({ data: [], meta: { total: 0 } })
    }
    const userIdScope = readsAll ? userIdFilter : selfId

    const callerIsSuperAdmin = reader.isSuperAdmin
    const now = new Date()

    // Hide every trace of protected roles (super_admin + provider_admin) —
    // both assignments AND any user who holds them anywhere — from
    // non-super-admin callers.
    const protectedUserIds = callerIsSuperAdmin
      ? null
      : new Set(
          (
            await prisma.rbacUserRole.findMany({
              where: {
                roleId: { in: [...PROTECTED_ROLE_IDS] },
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
              select: { userId: true },
            })
          ).map(r => r.userId),
        )

    // Provider view (default tenant) returns assignments across every
    // tenant so /security/users can render the per-tenant role
    // breakdown for users with memberships outside `default`. Without
    // this, a tenant_admin role on tenant-1 would be invisible from the
    // provider screen even though the user is listed there.
    const isProviderView = tenantId === DEFAULT_TENANT_ID
    const where: any = isProviderView ? {} : { tenantId }
    if (userIdScope) where.userId = userIdScope
    if (roleIdFilter) where.roleId = roleIdFilter
    if (!callerIsSuperAdmin) {
      where.roleId = { ...(where.roleId ? { equals: where.roleId } : {}), notIn: [...PROTECTED_ROLE_IDS] }
      if (protectedUserIds && protectedUserIds.size > 0) {
        where.userId = where.userId
          ? { equals: where.userId, notIn: Array.from(protectedUserIds) }
          : { notIn: Array.from(protectedUserIds) }
      }
    }

    const rows = await prisma.rbacUserRole.findMany({
      where,
      include: {
        user: { select: { id: true, email: true, name: true } },
        role: { select: { id: true, name: true, color: true, isSystem: true, audience: true } },
        grantedBy: { select: { email: true } },
      },
      orderBy: { grantedAt: "desc" },
    })

    // RbacUserRole.tenantId is a plain string column (no Prisma relation),
    // so we resolve tenant names via a separate batch query keyed on the
    // distinct tenant ids we've collected. The Map lookup keeps the
    // mapping O(1) when projecting the response.
    const tenantIdsInRows = Array.from(new Set(rows.map(r => r.tenantId).filter(Boolean)))
    const tenantsForRows = tenantIdsInRows.length > 0
      ? await prisma.tenant.findMany({
          where: { id: { in: tenantIdsInRows } },
          select: { id: true, name: true },
        })
      : []
    const tenantNameById = new Map(tenantsForRows.map(t => [t.id, t.name]))

    const assignments = rows.map(r => ({
      id: r.id,
      user_id: r.userId,
      role_id: r.roleId,
      tenant_id: r.tenantId,
      tenant_name: tenantNameById.get(r.tenantId) ?? null,
      scope_type: r.scopeType,
      scope_target: r.scopeTarget,
      granted_at: r.grantedAt.toISOString(),
      expires_at: r.expiresAt?.toISOString() ?? null,
      user_email: r.user.email,
      user_name: r.user.name,
      role_name: r.role.name,
      role_color: r.role.color,
      role_is_system: r.role.isSystem,
      granted_by_email: r.grantedBy?.email ?? null,
      // Provider service-desk rows are read-only here (ui#1336).
      managed_by: isServiceDeskManaged(r, tenantId) ? "service_desk" : null,
    }))

    // Surface the global role_super_admin assignment for super-admins who are
    // members of the current tenant. Without this they appear with no role in
    // /security/users of any non-default tenant — their assignment lives on
    // the provider tenant only. Visible to super-admin callers only (the hide
    // filter above already strips protected roles for everyone else).
    // Skipped in provider view: the where:{} clause already returns every
    // tenant's assignment.
    if (callerIsSuperAdmin && !isProviderView) {
      const crossTenantRows = await prisma.rbacUserRole.findMany({
        where: {
          roleId: "role_super_admin",
          tenantId: { not: tenantId },
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          user: {
            tenants: { some: { tenantId } },
          },
          ...(userIdScope ? { userId: userIdScope } : {}),
        },
        include: {
          user: { select: { id: true, email: true, name: true } },
          role: { select: { id: true, name: true, color: true, isSystem: true } },
          grantedBy: { select: { email: true } },
        },
      })

      // Pull names for any tenant ids we haven't already resolved above.
      const extraTenantIds = Array.from(new Set(crossTenantRows.map(r => r.tenantId).filter(t => t && !tenantNameById.has(t))))
      if (extraTenantIds.length > 0) {
        const extras = await prisma.tenant.findMany({
          where: { id: { in: extraTenantIds } },
          select: { id: true, name: true },
        })
        for (const t of extras) tenantNameById.set(t.id, t.name)
      }

      const seen = new Set(assignments.map(a => a.id))
      for (const r of crossTenantRows) {
        if (seen.has(r.id)) continue
        // Prepend so RoleChip (which picks roles[0]) shows "Super Admin" first.
        assignments.unshift({
          id: r.id,
          user_id: r.userId,
          role_id: r.roleId,
          tenant_id: r.tenantId,
          tenant_name: tenantNameById.get(r.tenantId) ?? null,
          scope_type: r.scopeType,
          scope_target: r.scopeTarget,
          granted_at: r.grantedAt.toISOString(),
          expires_at: r.expiresAt?.toISOString() ?? null,
          user_email: r.user.email,
          user_name: r.user.name,
          role_name: r.role.name,
          role_color: r.role.color,
          role_is_system: r.role.isSystem,
          granted_by_email: r.grantedBy?.email ?? null,
          managed_by: null,
        })
      }
    }

    // Transformer les résultats
    const data = assignments.map(a => ({
      id: a.id,
      user: {
        id: a.user_id,
        email: a.user_email,
        name: a.user_name,
      },
      role: {
        id: a.role_id,
        name: a.role_name,
        color: a.role_color,
        is_system: a.role_is_system,
      },
      // tenant_id/tenant_name surface the membership the assignment belongs to —
      // load-bearing for /security/rbac in provider view where one user can hold
      // different roles in different tenants, and for the AssignmentsTab grouping
      // key (user × role × tenant × scope_type) that keeps cross-tenant rows
      // separate instead of collapsing them into one misleading row.
      tenant_id: a.tenant_id,
      tenant_name: a.tenant_name,
      managed_by: a.managed_by,
      scope_type: a.scope_type,
      scope_target: a.scope_target,
      granted_at: a.granted_at,
      granted_by_email: a.granted_by_email,
      expires_at: a.expires_at,
    }))

    return NextResponse.json({
      data,
      meta: { total: data.length }
    })

  } catch (error: any) {
    console.error("GET /api/v1/rbac/assignments error:", error)

return NextResponse.json(
      { error: error.message || "Server error" },
      { status: 500 }
    )
  }
}

export const GET = withPublicApiGuard("rbac-assignments-list", handleGet)

// POST /api/v1/rbac/assignments - Assigner un rôle à un utilisateur
async function handlePost(req: Request) {
  const demo = demoResponse(req)
  if (demo) return demo

  try {
    // A session needs admin.rbac in its tenant; a token needs it from its
    // rbac:write scope and never acts as a super admin.
    const writer = await authorizeAdminWrite("admin.rbac")
    if (writer.denied) return writer.denied

    const tenantId = await getCurrentTenantId()

    const body = await req.json()
    const { user_id, role_id, scope_type, scope_target, expires_at, tenant_id: bodyTenantId } = body

    if (!user_id || !role_id) {
      return NextResponse.json({ error: "user_id and role_id are required" }, { status: 400 })
    }

    // Provider-tenant admins may target any tenant by passing `tenant_id` in
    // the body — that's how /security/rbac in provider view assigns roles
    // across the MSP fleet. Tenant-scoped operators stay pinned to their own
    // tenant (silently ignore the field) so they can't escalate by writing
    // assignments outside their scope.
    const isProviderView = tenantId === DEFAULT_TENANT_ID
    const targetTenantId = isProviderView && typeof bodyTenantId === "string" && bodyTenantId.length > 0
      ? bodyTenantId
      : tenantId

    if (targetTenantId !== tenantId) {
      const tenantExists = await prisma.tenant.findUnique({
        where: { id: targetTenantId },
        select: { id: true, enabled: true },
      })
      if (!tenantExists || !tenantExists.enabled) {
        return NextResponse.json({ error: "Tenant not found" }, { status: 404 })
      }
    }

    // Prevent self-escalation / self-lockout: a user cannot change their own
    // RBAC assignments. Another admin must do it.
    if (user_id === writer.selfUserId) {
      return NextResponse.json({ error: ownRolesError(writer, "change") }, { status: 400 })
    }

    // The rules every role grant obeys (lib/rbac/assignmentGuards.ts):
    // provider-only and protected roles stay in the provider tenant, protected
    // roles and targets are a super admin's business, the role exists and is
    // reachable from the target tenant, and NIC identity rights come from a
    // super admin.
    const guard = await guardRoleAssignment({
      callerUserId: writer.userId ?? "",
      roleId: role_id,
      targetTenantId,
      targetUserId: user_id,
    })
    if (!guard.ok) return guard.response!
    const role = guard.role!

    // Default to "inherit" so a manual assignment follows the role's default
    // scope, just like SSO does (issue #383). Explicit scopes still override.
    const scopeCheck = validateAssignmentScope(scope_type || "inherit", scope_target)
    if (!scopeCheck.ok) {
      return NextResponse.json({ error: scopeCheck.error }, { status: 400 })
    }
    const scopeType = scopeCheck.scopeType
    const scopeTarget = scopeCheck.scopeTarget
    const clusterError = await kubernetesClusterTargetError(scopeType, scopeTarget, targetTenantId)
    if (clusterError) return NextResponse.json({ error: clusterError }, { status: 400 })

    // Vérifier que l'utilisateur existe
    const user = await prisma.user.findUnique({
      where: { id: user_id },
      select: { id: true, email: true },
    })

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 })
    }

    // Tenant membership check: refuse to bind a role to a tenant the target
    // user doesn't belong to. Without this, /security/rbac in provider view
    // would happily create assignments that fire through hasPermission but
    // never apply because every tenant-aware route filters by the session's
    // tenantId — leaving "latent" rows that surface as confusing extra
    // entries in the rbac and users pages. Super admins are exempt because
    // their role is cross-tenant by design and not tied to any single
    // UserTenant row.
    if (!(await isUserSuperAdmin(user_id))) {
      const membership = await prisma.userTenant.findUnique({
        where: { userId_tenantId: { userId: user_id, tenantId: targetTenantId } },
        select: { userId: true },
      })
      if (!membership) {
        return NextResponse.json(
          { error: "The user is not a member of this tenant" },
          { status: 400 }
        )
      }
    }

    // A user may hold several roles in the same tenant, each on its own scope
    // (issue #1188): loadUserGrants attaches every role's permissions to that
    // grant's scope only. Only the exact same grant is refused below.
    // Vérifier que cette assignation n'existe pas déjà (within target tenant).
    // SQLite traitait NULL via COALESCE pour comparer scope_target — on
    // reproduit ça en filtrant null vs string explicitement.
    const existingAssignment = await prisma.rbacUserRole.findFirst({
      where: {
        userId: user_id,
        roleId: role_id,
        scopeType,
        scopeTarget,
        tenantId: targetTenantId,
      },
      select: { id: true },
    })

    if (existingAssignment) {
      return NextResponse.json({ error: "This assignment already exists" }, { status: 400 })
    }

    const id = `assign_${nanoid(12)}`
    const now = new Date()
    const expiresAt = expires_at ? new Date(expires_at) : null

    await prisma.rbacUserRole.create({
      data: {
        id,
        userId: user_id,
        roleId: role_id,
        scopeType,
        scopeTarget,
        tenantId: targetTenantId,
        grantedById: writer.userId ?? null,
        grantedAt: now,
        expiresAt,
      },
    })
    // A personal kubectl access follows the rights of its user.
    await userRightsChanged(user_id)

    // Audit
    await audit({
      action: "rbac_role_assigned",
      category: "security",
      userId: writer.userId,
      userEmail: writer.userEmail,
      resourceType: "user",
      resourceId: user_id,
      resourceName: user.email,
      details: {
        role_name: role.name,
        role_id,
        scope_type: scopeType,
        scope_target: scopeTarget,
        tenant_id: targetTenantId,
      },
      status: "success"
    })

    return NextResponse.json({
      data: {
        id,
        user_id,
        role_id,
        tenant_id: targetTenantId,
        scope_type: scopeType,
        scope_target: scopeTarget,
        granted_at: now.toISOString(),
        expires_at: expiresAt?.toISOString() ?? null,
      }
    }, { status: 201 })

  } catch (error: any) {
    console.error("POST /api/v1/rbac/assignments error:", error)

return NextResponse.json(
      { error: error.message || "Server error" },
      { status: 500 }
    )
  }
}

export const POST = withAudit({ category: "security", resourceType: "assignment" }, withPublicApiGuard("rbac-assignment-create", handlePost))
