/**
 * DELETE /api/v1/admin/users/[id]/sessions — admin revokes every session of
 * another user (or their own, targeted explicitly).
 *
 * Guarded by checkPermission(PERMISSIONS.ADMIN_USERS) — the same permission
 * the user-management routes already require — not requireSuperAdminCaller.
 * PATCH /api/v1/users/[id] can already revoke every session of a user (by
 * disabling the account) under that same permission, so gating this
 * standalone action behind super-admin would be strictly more restrictive
 * than an existing route producing the same effect.
 *
 * That permission check alone only proves the caller holds admin.users
 * somewhere — it says nothing about which target user they may act on. So,
 * matching every handler in the sibling `users/[id]/route.ts` exactly, this
 * route also applies the two shared guards from
 * `@/lib/rbac/userTargetGuards` in the same order: the protected-target
 * check first, then tenant resolution + membership (with the provider-view
 * bypass). Those two guards are NOT mocked in this file — their own
 * dependencies (`isUserProtected`, `isUserSuperAdmin`, `prisma.userTenant`)
 * are, so the real shared implementation runs and any drift in the wiring
 * would show up here.
 *
 * The admin surface exposes a count and nothing else: the response body must
 * never carry ipAddress or userAgent, and no per-session detail is logged to
 * the audit trail either.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { callRoute, readJson } from "@/__tests__/setup/route-test"

const {
  getServerSessionMock,
  checkPermissionMock,
  isUserProtectedMock,
  isUserSuperAdminMock,
  getCurrentTenantIdMock,
  revokeAllSessionsMock,
  userFindUniqueMock,
  userTenantFindUniqueMock,
  auditMock,
} = vi.hoisted(() => ({
  getServerSessionMock: vi.fn(),
  checkPermissionMock: vi.fn(),
  isUserProtectedMock: vi.fn(),
  isUserSuperAdminMock: vi.fn(),
  getCurrentTenantIdMock: vi.fn(),
  revokeAllSessionsMock: vi.fn(),
  userFindUniqueMock: vi.fn(),
  userTenantFindUniqueMock: vi.fn(),
  auditMock: vi.fn<typeof import("@/lib/audit").audit>(async () => "audit-id"),
}))

// The audit wrapper asks who the caller is to clear a refusal of host names
// (lib/vdc/hostNames): left out here, these tests count the lookups of the route.
vi.mock('@/lib/vdc/hostNames', async io => ({
  ...await io<typeof import('@/lib/vdc/hostNames')>(),
  withoutHostNamesInErrorResponse: async (res: Response) => res,
}))

vi.mock("next-auth", () => ({ getServerSession: getServerSessionMock }))
vi.mock("@/lib/auth/config", () => ({ authOptions: {} }))
vi.mock("@/lib/rbac", () => ({
  checkPermission: checkPermissionMock,
  PERMISSIONS: { ADMIN_USERS: "admin.users" },
  isUserProtected: isUserProtectedMock,
  isUserSuperAdmin: isUserSuperAdminMock,
}))
vi.mock("@/lib/tenant", () => ({
  DEFAULT_TENANT_ID: "default",
  getCurrentTenantId: getCurrentTenantIdMock,
}))
vi.mock("@/lib/auth/sessions", () => ({ revokeAllSessions: revokeAllSessionsMock }))
vi.mock("@/lib/audit", async () => {
  // audit() flips the request's audit scope so withAudit() adds no row of its
  // own (#1105); the stand-in must do the same or every explicit row doubles.
  const { markAuditExplicit } = await vi.importActual<typeof import("@/lib/audit/scope")>("@/lib/audit/scope")
  return { audit: (...a: Parameters<typeof import("@/lib/audit").audit>) => { markAuditExplicit(); return auditMock(...a) } }
})
vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    user: { findUnique: userFindUniqueMock },
    userTenant: { findUnique: userTenantFindUniqueMock, count: async () => 0 },
    rbacServiceDeskAssignment: { findFirst: async () => null },
    rbacUserRole: { findFirst: async () => null },
  },
}))

async function importDELETE() {
  const mod = await import("./route")
  return mod.DELETE
}

describe("DELETE /api/v1/admin/users/[id]/sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getServerSessionMock.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } })
    checkPermissionMock.mockResolvedValue(null)
    isUserProtectedMock.mockResolvedValue(false)
    isUserSuperAdminMock.mockResolvedValue(false)
    // Provider view by default (default tenant) — matches the sibling
    // routes' default bypass path used by most of these tests; the
    // tenant-scoped path is exercised explicitly below.
    getCurrentTenantIdMock.mockResolvedValue("default")
    userFindUniqueMock.mockResolvedValue({ id: "target-1", email: "target@example.com" })
    userTenantFindUniqueMock.mockResolvedValue(null)
    revokeAllSessionsMock.mockResolvedValue(3)
    auditMock.mockResolvedValue("audit-id")
  })

  it("returns the denial checkPermission produces and never calls revokeAllSessions", async () => {
    const denial = new Response(JSON.stringify({ error: "Permission denied: admin.users" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
    checkPermissionMock.mockResolvedValue(denial)

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(res.status).toBe(403)
    expect(revokeAllSessionsMock).not.toHaveBeenCalled()
    expect(userFindUniqueMock).not.toHaveBeenCalled()
    // The route never reached its own audit(): the refusal row is withAudit()'s.
    expect(auditMock).toHaveBeenCalledTimes(1)
    expect(auditMock.mock.calls[0][0]).toMatchObject({
      category: "users",
      action: "delete",
      resourceType: "user",
      resourceId: "target-1",
      status: "failure",
      errorMessage: "Permission denied: admin.users",
      details: expect.objectContaining({ method: "DELETE", httpStatus: 403, params: { id: "target-1" } }),
    })
  })

  it("revokes every session of the TARGET user, not the caller — no exception sid", async () => {
    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(res.status).toBe(200)
    expect(revokeAllSessionsMock).toHaveBeenCalledTimes(1)
    expect(revokeAllSessionsMock).toHaveBeenCalledWith("target-1")
    // Called with exactly one argument: no exception sid is passed through.
    expect(revokeAllSessionsMock.mock.calls[0]).toEqual(["target-1"])
  })

  it("allows an admin to target their own account", async () => {
    getServerSessionMock.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } })
    userFindUniqueMock.mockResolvedValue({ id: "admin-1", email: "admin@example.com" })

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "admin-1" } })

    expect(res.status).toBe(200)
    expect(revokeAllSessionsMock).toHaveBeenCalledWith("admin-1")
  })

  it("returns { data: { revoked } } with no ipAddress or userAgent key anywhere in the body", async () => {
    revokeAllSessionsMock.mockResolvedValue(5)

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    const body = await readJson<any>(res)
    expect(body).toEqual({ data: { revoked: 5 } })

    const serialised = JSON.stringify(body)
    expect(serialised).not.toMatch(/ipAddress/i)
    expect(serialised).not.toMatch(/userAgent/i)
  })

  it("writes an audit entry naming the target but no session-identifying detail", async () => {
    const DELETE = await importDELETE()
    await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(auditMock).toHaveBeenCalledTimes(1)
    const entry = auditMock.mock.calls[0][0]
    expect(entry.category).toBe("auth")
    expect(entry.resourceType).toBe("user")
    expect(entry.resourceId).toBe("target-1")
    expect(entry.resourceName).toBe("target@example.com")
    expect(entry.userId).toBe("admin-1")

    const serialised = JSON.stringify(entry)
    expect(serialised).not.toMatch(/ipAddress/i)
    expect(serialised).not.toMatch(/userAgent/i)
  })

  it("returns the sibling's 404 (and the sibling's exact message) when the target does not exist", async () => {
    userFindUniqueMock.mockResolvedValue(null)

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "ghost" } })

    expect(res.status).toBe(404)
    expect(await readJson<any>(res)).toEqual({ error: "User not found" })
    expect(revokeAllSessionsMock).not.toHaveBeenCalled()
  })

  it("refuses a non-super-admin caller targeting a protected (super_admin) user, before any tenant lookup", async () => {
    isUserProtectedMock.mockResolvedValue(true)
    isUserSuperAdminMock.mockResolvedValue(false)

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(res.status).toBe(404)
    expect(await readJson<any>(res)).toEqual({ error: "User not found" })
    expect(revokeAllSessionsMock).not.toHaveBeenCalled()
    expect(isUserSuperAdminMock).toHaveBeenCalledWith("admin-1")
    // Blocked before tenant resolution / target lookup ever runs — same
    // order as GET/PATCH/DELETE /api/v1/users/[id].
    expect(getCurrentTenantIdMock).not.toHaveBeenCalled()
    expect(userFindUniqueMock).not.toHaveBeenCalled()
    expect(userTenantFindUniqueMock).not.toHaveBeenCalled()
  })

  it("allows a super-admin caller to target a protected (super_admin) user", async () => {
    isUserProtectedMock.mockResolvedValue(true)
    isUserSuperAdminMock.mockResolvedValue(true)

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(res.status).toBe(200)
    expect(revokeAllSessionsMock).toHaveBeenCalledWith("target-1")
  })

  it("returns the sibling's 404 when a tenant-scoped caller's target has no membership in their tenant", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-a")
    userTenantFindUniqueMock.mockResolvedValue(null)

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(res.status).toBe(404)
    expect(await readJson<any>(res)).toEqual({ error: "User not found" })
    expect(revokeAllSessionsMock).not.toHaveBeenCalled()
    expect(userTenantFindUniqueMock).toHaveBeenCalledWith({
      where: { userId_tenantId: { userId: "target-1", tenantId: "tenant-a" } },
      include: { user: true },
    })
    // Tenant-scoped path never falls back to the cross-tenant lookup.
    expect(userFindUniqueMock).not.toHaveBeenCalled()
  })

  it("revokes a tenant-scoped caller's own-tenant target found via membership", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-a")
    userTenantFindUniqueMock.mockResolvedValue({
      user: { id: "target-1", email: "target@example.com" },
    })

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(res.status).toBe(200)
    expect(revokeAllSessionsMock).toHaveBeenCalledWith("target-1")
    const entry = auditMock.mock.calls[0][0]
    expect(entry.resourceName).toBe("target@example.com")
  })

  it("lets a provider-view caller target a user regardless of tenant (sibling bypass)", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    userFindUniqueMock.mockResolvedValue({ id: "target-1", email: "target@example.com" })

    const DELETE = await importDELETE()
    const res = await callRoute(DELETE as any, { method: "DELETE", params: { id: "target-1" } })

    expect(res.status).toBe(200)
    // Bypasses tenant membership entirely, same as the sibling routes.
    expect(userTenantFindUniqueMock).not.toHaveBeenCalled()
    expect(revokeAllSessionsMock).toHaveBeenCalledWith("target-1")
  })
})
