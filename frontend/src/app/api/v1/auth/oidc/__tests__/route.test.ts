/**
 * Tests for GET/PUT /api/v1/auth/oidc, focused on the SSO-only login flags
 * (show_local_login / force_sso_redirect) and the anti-lockout coercion.
 * Route deps are mocked; the handler is imported after the mocks are wired.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { callRoute, readJson, deniedPermissionResponse } from "@/__tests__/setup/route-test"

const requireProviderAdminMock = vi.fn()
const getRBACContextMock = vi.fn()
const findUniqueMock = vi.fn()
const upsertMock = vi.fn()
const encryptSecretMock = vi.fn()
const normalizeGroupGrantMappingMock = vi.fn()
const tenantFindManyMock = vi.fn()
const vdcFindManyMock = vi.fn()
const auditMock = vi.fn()
const roleFindManyMock = vi.fn()

vi.mock("@/lib/rbac", () => ({
  getRBACContext: getRBACContextMock,
  PERMISSIONS: { ADMIN_SETTINGS: "admin.settings" },
  PROTECTED_ROLE_IDS: ["role_super_admin", "role_provider_admin"],
  PROVIDER_ONLY_ROLE_IDS: ["role_operator", "role_vm_admin", "role_viewer", "role_vm_user"],
}))

// Provider-only route: requireProviderAdmin stands for the tenant gate AND
// admin.settings, so one mock covers both.
vi.mock("@/lib/tenant/providerGuard", () => ({ requireProviderAdmin: requireProviderAdminMock }))

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    oidcConfig: { findUnique: findUniqueMock, upsert: upsertMock },
    // The route serves the tenant / vDC picker lists itself, and validates the
    // mapping targets against them on save.
    tenant: { findMany: tenantFindManyMock },
    vdc: { findMany: vdcFindManyMock },
    rbacRole: { findMany: roleFindManyMock },
  },
}))

vi.mock("@/lib/crypto/secret", () => ({ encryptSecret: encryptSecretMock }))

vi.mock("@/lib/auth/groupMapping", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/auth/groupMapping")>()),
  normalizeGroupGrantMapping: normalizeGroupGrantMappingMock,
}))

vi.mock("@/lib/audit", () => ({ audit: auditMock }))

async function importRoute() {
  return await import("../route")
}

beforeEach(() => {
  vi.clearAllMocks()
  findUniqueMock.mockReset().mockResolvedValue(null)
  // Allowed by default; individual tests override to test the denied path.
  requireProviderAdminMock.mockResolvedValue(null)
  // A super admin by default: the protected-role rule is tested on its own.
  getRBACContextMock.mockResolvedValue({ userId: "u1", isAdmin: true, tenantId: "default" })
  normalizeGroupGrantMappingMock.mockReturnValue([])
  tenantFindManyMock.mockResolvedValue([])
  vdcFindManyMock.mockResolvedValue([])
  upsertMock.mockResolvedValue({})
  auditMock.mockResolvedValue(undefined)
  // System roles, global: every mapping target resolves unless a test says otherwise.
  roleFindManyMock.mockImplementation(async ({ where }: any) =>
    (where.id.in as string[]).map(id => ({ id, name: id, isSystem: true, tenantId: null, audience: null, publishAll: false, publications: [], permissions: [] })),
  )
})

// ─── GET ────────────────────────────────────────────────────────────────────

describe("GET /api/v1/auth/oidc", () => {
  it("returns the denied response when the provider guard refuses (customer tenant admin)", async () => {
    requireProviderAdminMock.mockResolvedValue(deniedPermissionResponse())
    const { GET } = await importRoute()
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(403)
    expect(findUniqueMock).not.toHaveBeenCalled()
  })

  it("returns safe defaults (local visible, no redirect) when no config row exists", async () => {
    findUniqueMock.mockResolvedValue(null)
    const { GET } = await importRoute()
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.data.enabled).toBe(false)
    expect(body.data.show_local_login).toBe(true)
    expect(body.data.force_sso_redirect).toBe(false)
    // A configuration written from scratch requires a verified e-mail.
    expect(body.data.require_verified_email).toBe(true)
    expect(body.data.idp_verifies_email).toBe(false)
    expect(body.data.hasClientSecret).toBe(false)
    // The form always receives the entry-list shape, empty here.
    expect(body.data.group_role_mapping).toBe("[]")
    expect(body.data.tenants).toEqual([])
    expect(body.data.vdcs).toEqual([])
  })

  it("serves the origin the server itself uses towards the IdP", async () => {
    // The form prints the callback + post-logout URLs the admin must register;
    // taking them from window.location would show a different host than the one
    // we actually send whenever NEXTAUTH_URL is set.
    findUniqueMock.mockResolvedValue(null)
    const previous = process.env.NEXTAUTH_URL
    process.env.NEXTAUTH_URL = "https://pxc.example.com/"
    try {
      const { GET } = await importRoute()
      const body = await readJson<any>(await callRoute(GET as any, { method: "GET" }))
      expect(body.data.app_origin).toBe("https://pxc.example.com")
    } finally {
      if (previous === undefined) delete process.env.NEXTAUTH_URL
      else process.env.NEXTAUTH_URL = previous
    }
  })

  it("falls back to the request origin when NEXTAUTH_URL is unset", async () => {
    findUniqueMock.mockResolvedValue(null)
    const previous = process.env.NEXTAUTH_URL
    delete process.env.NEXTAUTH_URL
    try {
      const { GET } = await importRoute()
      const body = await readJson<any>(await callRoute(GET as any, { method: "GET" }))
      expect(body.data.app_origin).toBe("http://test.local")
    } finally {
      if (previous !== undefined) process.env.NEXTAUTH_URL = previous
    }
  })

  it("returns the persisted flags and serializes the group mapping when a row exists", async () => {
    findUniqueMock.mockResolvedValue({
      enabled: true,
      providerName: "Okta",
      issuerUrl: "https://idp.example.com",
      clientId: "cid",
      scopes: "openid",
      authorizationUrl: null,
      tokenUrl: null,
      userinfoUrl: null,
      claimEmail: "email",
      claimName: "name",
      claimGroups: "groups",
      autoProvision: true,
      defaultRole: "viewer",
      showLocalLogin: false,
      forceSsoRedirect: true,
      requireVerifiedEmail: false,
      idpVerifiesEmail: true,
      groupRoleMapping: { admin: "role_admin" },
      clientSecretEnc: "enc:secret",
    })
    const { GET } = await importRoute()
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.data.require_verified_email).toBe(false)
    expect(body.data.idp_verifies_email).toBe(true)
    expect(body.data.show_local_login).toBe(false)
    expect(body.data.force_sso_redirect).toBe(true)
    expect(body.data.hasClientSecret).toBe(true)
    // A legacy flat row is normalised to entries on the way out, so saving the
    // form back does not silently rewrite the mapping into something else.
    normalizeGroupGrantMappingMock.mockReturnValue([
      { group: "admin", tenantId: "default", vdcId: null, role: "role_admin" },
    ])
    const res2 = await callRoute(GET as any, { method: "GET" })
    expect(await readJson<any>(res2).then(b => b.data.group_role_mapping)).toBe(
      JSON.stringify([{ group: "admin", tenant: "default", vdc: "", role: "role_admin" }]),
    )
  })

  it("returns 500 when the lookup throws", async () => {
    findUniqueMock.mockRejectedValue(new Error("db down"))
    const { GET } = await importRoute()
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(500)
  })
})

// ─── PUT ────────────────────────────────────────────────────────────────────

describe("PUT /api/v1/auth/oidc", () => {
  it("returns the denied response when the provider guard refuses (customer tenant admin)", async () => {
    requireProviderAdminMock.mockResolvedValue(deniedPermissionResponse())
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: { enabled: true } })
    expect(res.status).toBe(403)
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("rejects an enabled config with no issuer URL", async () => {
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: { enabled: true } })
    expect(res.status).toBe(400)
    const body = await readJson<any>(res)
    expect(body.error).toBe("Issuer URL is required")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("rejects an enabled config with an issuer but no client ID", async () => {
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: { enabled: true, issuer_url: "https://idp.example.com" },
    })
    expect(res.status).toBe(400)
    const body = await readJson<any>(res)
    expect(body.error).toBe("Client ID is required")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("persists the SSO-only flags when OIDC is enabled", async () => {
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: {
        enabled: true,
        issuer_url: "https://idp.example.com",
        client_id: "cid",
        show_local_login: false,
        force_sso_redirect: true,
      },
    })
    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.success).toBe(true)
    expect(upsertMock).toHaveBeenCalledTimes(1)
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update.showLocalLogin).toBe(false)
    expect(arg.update.forceSsoRedirect).toBe(true)
    expect(arg.create.showLocalLogin).toBe(false)
    expect(arg.create.forceSsoRedirect).toBe(true)
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: "oidc_config", action: "update" }),
    )
  })

  it("persists the verified e-mail settings", async () => {
    const { PUT } = await importRoute()
    await callRoute(PUT as any, {
      method: "PUT",
      body: { enabled: false, require_verified_email: false, idp_verifies_email: true },
    })
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update.requireVerifiedEmail).toBe(false)
    expect(arg.update.idpVerifiesEmail).toBe(true)
  })

  it("persists the mapped group requirement, and keeps the stored one when a client does not send it", async () => {
    normalizeGroupGrantMappingMock.mockReturnValue([{ group: "ops", tenantId: "default", vdcId: null, role: "role_viewer" }])
    tenantFindManyMock.mockResolvedValue([{ id: "default" }])
    const { PUT } = await importRoute()
    const saved = await callRoute(PUT as any, { method: "PUT", body: { enabled: false, require_group: true } })
    expect(saved.status).toBe(200)
    expect(upsertMock.mock.calls[0][0].update.requireGroup).toBe(true)

    await callRoute(PUT as any, { method: "PUT", body: { enabled: false } })
    expect(upsertMock.mock.calls[1][0].update).not.toHaveProperty("requireGroup")
  })

  it("refuses to require a mapped group while the mapping is empty", async () => {
    const { PUT } = await importRoute()
    normalizeGroupGrantMappingMock.mockReturnValue([])
    const res = await callRoute(PUT as any, { method: "PUT", body: { enabled: false, require_group: true } })
    expect(res.status).toBe(400)
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("keeps the stored verified e-mail settings when a client does not send them", async () => {
    const { PUT } = await importRoute()
    await callRoute(PUT as any, { method: "PUT", body: { enabled: false } })
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update).not.toHaveProperty("requireVerifiedEmail")
    expect(arg.update).not.toHaveProperty("idpVerifiesEmail")
  })

  it("coerces the flags to safe values when OIDC is disabled (anti-lockout)", async () => {
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      // Stale flags carried by the form while disabling OIDC must not stick.
      body: { enabled: false, show_local_login: false, force_sso_redirect: true },
    })
    expect(res.status).toBe(200)
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update.showLocalLogin).toBe(true)
    expect(arg.update.forceSsoRedirect).toBe(false)
    expect(arg.update.clientSecretEnc).toBeUndefined()
    expect(encryptSecretMock).not.toHaveBeenCalled()
  })

  it("encrypts and stores the client secret only when a fresh value is submitted", async () => {
    encryptSecretMock.mockReturnValue("enc:newsecret")
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: {
        enabled: true,
        issuer_url: "https://idp.example.com",
        client_id: "cid",
        client_secret: "newsecret",
      },
    })
    expect(res.status).toBe(200)
    expect(encryptSecretMock).toHaveBeenCalledWith("newsecret")
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update.clientSecretEnc).toBe("enc:newsecret")
    expect(arg.create.clientSecretEnc).toBe("enc:newsecret")
  })

  it("returns 500 when the upsert throws", async () => {
    upsertMock.mockRejectedValue(new Error("db down"))
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: { enabled: true, issuer_url: "https://idp.example.com", client_id: "cid" },
    })
    expect(res.status).toBe(500)
  })
})

// ─── PUT: tenant / vDC mapping targets ──────────────────────────────────────

describe("PUT /api/v1/auth/oidc — group mapping targets", () => {
  const validBody = {
    enabled: true,
    issuer_url: "https://idp.example.com",
    client_id: "cid",
  }

  it("rejects a mapping pointing at an unknown tenant", async () => {
    normalizeGroupGrantMappingMock.mockReturnValue([
      { group: "ops", tenantId: "t_ghost", vdcId: null, role: "role_operator" },
    ])
    tenantFindManyMock.mockResolvedValue([])

    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: validBody })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toContain("t_ghost")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("rejects a mapping pointing at an unknown vDC", async () => {
    normalizeGroupGrantMappingMock.mockReturnValue([
      { group: "ops", tenantId: "t_acme", vdcId: "vdc_ghost", role: "role_operator" },
    ])
    tenantFindManyMock.mockResolvedValue([{ id: "t_acme" }])
    vdcFindManyMock.mockResolvedValue([])

    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: validBody })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toContain("vdc_ghost")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("rejects a vDC that belongs to another tenant", async () => {
    // Saving this would grant nothing at login (the sync drops the grant), so
    // it has to fail loudly at save time instead.
    normalizeGroupGrantMappingMock.mockReturnValue([
      { group: "ops", tenantId: "t_acme", vdcId: "vdc_prod", role: "role_operator" },
    ])
    tenantFindManyMock.mockResolvedValue([{ id: "t_acme" }])
    vdcFindManyMock.mockResolvedValue([{ id: "vdc_prod", tenantId: "t_other" }])

    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: validBody })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toContain("t_other")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("persists the entry list when every target resolves", async () => {
    const grants = [{ group: "ops", tenantId: "t_acme", vdcId: "vdc_prod", role: "role_tenant_operator" }]
    normalizeGroupGrantMappingMock.mockReturnValue(grants)
    tenantFindManyMock.mockResolvedValue([{ id: "t_acme" }])
    vdcFindManyMock.mockResolvedValue([{ id: "vdc_prod", tenantId: "t_acme" }])

    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: validBody })
    expect(res.status).toBe(200)
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update.groupRoleMapping).toEqual(grants)
    expect(arg.create.groupRoleMapping).toEqual(grants)
  })
})

// ─── Mapping strategy (issue #992) ──────────────────────────────────────────

describe("/api/v1/auth/oidc — group mapping strategy", () => {
  const validBody = {
    enabled: true,
    issuer_url: "https://idp.example.com",
    client_id: "cid",
  }

  it("persists the submitted strategy", async () => {
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: { ...validBody, group_mapping_strategy: "cumulative" },
    })
    expect(res.status).toBe(200)
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update.groupMappingStrategy).toBe("cumulative")
    expect(arg.create.groupMappingStrategy).toBe("cumulative")
  })

  it("falls back to first_match on a missing or unknown strategy", async () => {
    const { PUT } = await importRoute()
    await callRoute(PUT as any, { method: "PUT", body: validBody })
    expect(upsertMock.mock.calls[0][0].update.groupMappingStrategy).toBe("first_match")

    upsertMock.mockClear()
    await callRoute(PUT as any, {
      method: "PUT",
      body: { ...validBody, group_mapping_strategy: "whatever" },
    })
    expect(upsertMock.mock.calls[0][0].update.groupMappingStrategy).toBe("first_match")
  })

  it("serves the stored strategy, and first_match for a row written before v1.5", async () => {
    findUniqueMock.mockResolvedValue({
      enabled: true,
      providerName: "Okta",
      issuerUrl: "https://idp.example.com",
      clientId: "cid",
      claimGroups: "groups",
      defaultRole: "viewer",
      showLocalLogin: true,
      forceSsoRedirect: false,
      groupRoleMapping: [],
      groupMappingStrategy: "cumulative",
    })
    const { GET } = await importRoute()
    const res = await callRoute(GET as any, { method: "GET" })
    expect(await readJson<any>(res).then(b => b.data.group_mapping_strategy)).toBe("cumulative")

    findUniqueMock.mockResolvedValue({
      enabled: true,
      providerName: "Okta",
      issuerUrl: "https://idp.example.com",
      clientId: "cid",
      claimGroups: "groups",
      defaultRole: "viewer",
      showLocalLogin: true,
      forceSsoRedirect: false,
      groupRoleMapping: {},
      groupMappingStrategy: null,
    })
    const res2 = await callRoute(GET as any, { method: "GET" })
    expect(await readJson<any>(res2).then(b => b.data.group_mapping_strategy)).toBe("first_match")
  })

  it("answers first_match when no config row exists yet", async () => {
    findUniqueMock.mockResolvedValue(null)
    const { GET } = await importRoute()
    const res = await callRoute(GET as any, { method: "GET" })
    expect(await readJson<any>(res).then(b => b.data.group_mapping_strategy)).toBe("first_match")
  })
})

// ─── Provider-only gate and protected roles ─────────────────────────────────

describe("/api/v1/auth/oidc — provider tenant and protected roles", () => {
  const validBody = {
    enabled: true,
    issuer_url: "https://idp.example.com",
    client_id: "cid",
  }

  it("asks the guard for admin.settings in the provider tenant and never reads the row when refused", async () => {
    requireProviderAdminMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "This operation is only available from the provider tenant" }), { status: 403 }),
    )
    const { GET, PUT } = await importRoute()
    expect((await callRoute(GET as any, { method: "GET" })).status).toBe(403)
    expect((await callRoute(PUT as any, { method: "PUT", body: validBody })).status).toBe(403)
    expect(requireProviderAdminMock).toHaveBeenCalledWith("admin.settings")
    expect(findUniqueMock).not.toHaveBeenCalled()
    expect(tenantFindManyMock).not.toHaveBeenCalled()
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("refuses role_super_admin as the default role unless the caller is a super admin", async () => {
    getRBACContextMock.mockResolvedValue({ userId: "u2", isAdmin: false, tenantId: "default" })
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: { ...validBody, default_role: "role_super_admin" } })
    expect(res.status).toBe(403)
    expect((await readJson<any>(res)).error).toBe(
      "Only a super admin can set role_super_admin as the SSO default role or a group mapping target",
    )
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("recognises the bare OIDC spelling and a protected group mapping target", async () => {
    getRBACContextMock.mockResolvedValue({ userId: "u2", isAdmin: false, tenantId: "default" })
    normalizeGroupGrantMappingMock.mockReturnValue([
      { group: "ops", tenantId: "default", vdcId: null, role: "role_provider_admin" },
    ])
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: { ...validBody, default_role: "super_admin" } })
    expect(res.status).toBe(403)
    expect((await readJson<any>(res)).error).toContain("role_super_admin, role_provider_admin")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("lets a super admin save a protected default role, and anyone save an ordinary one without the lookup", async () => {
    const { PUT } = await importRoute()
    expect((await callRoute(PUT as any, { method: "PUT", body: { ...validBody, default_role: "role_super_admin" } })).status).toBe(200)
    expect(upsertMock.mock.calls[0][0].update.defaultRole).toBe("role_super_admin")

    getRBACContextMock.mockClear()
    getRBACContextMock.mockResolvedValue({ userId: "u2", isAdmin: false, tenantId: "default" })
    expect((await callRoute(PUT as any, { method: "PUT", body: { ...validBody, default_role: "viewer" } })).status).toBe(200)
    expect(getRBACContextMock).not.toHaveBeenCalled()
  })
})

// ─── Outbound proxy towards the IdP (roadmap#78) ────────────────────────────

describe("/api/v1/auth/oidc — outbound proxy", () => {
  const base = { enabled: true, issuer_url: "https://idp.example.com", client_id: "cid" }

  beforeEach(() => {
    vi.unstubAllEnvs()
    vi.stubEnv("HTTPS_PROXY", "")
    vi.stubEnv("HTTP_PROXY", "")
  })

  it("serves the saved proxy, flags the password without returning it, and shows the environment proxy", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://envuser:envpass@squid.corp:3128")
    findUniqueMock.mockResolvedValue({
      enabled: true,
      providerName: "Entra",
      issuerUrl: "https://login.example.com/t/v2.0",
      clientId: "cid",
      clientSecretEnc: "enc",
      groupRoleMapping: [],
      groupMappingStrategy: "first_match",
      proxyUrl: "http://proxy.corp:8080",
      proxyUsername: "svc-proxcenter",
      proxyPasswordEnc: "enc:pw",
      proxyBypass: ".corp.example.com",
    })
    const { GET } = await importRoute()
    const res = await callRoute(GET as any, { method: "GET" })
    const body = await readJson<any>(res)
    expect(body.data.proxy_url).toBe("http://proxy.corp:8080")
    expect(body.data.proxy_username).toBe("svc-proxcenter")
    expect(body.data.proxy_bypass).toBe(".corp.example.com")
    expect(body.data.hasProxyPassword).toBe(true)
    expect(body.data.env_proxy).toBe("http://squid.corp:3128")
    const raw = JSON.stringify(body)
    expect(raw).not.toContain("enc:pw")
    expect(raw).not.toContain("envpass")
  })

  it("answers empty proxy fields and no environment proxy when nothing is configured", async () => {
    findUniqueMock.mockResolvedValue(null)
    const { GET } = await importRoute()
    const body = await readJson<any>(await callRoute(GET as any, { method: "GET" }))
    expect(body.data).toMatchObject({ proxy_url: "", proxy_username: "", proxy_bypass: "", hasProxyPassword: false, env_proxy: null })
  })

  it("normalises the proxy URL and encrypts the password", async () => {
    encryptSecretMock.mockReturnValue("enc:pw")
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: { ...base, proxy_url: " http://proxy.corp:3128/ ", proxy_username: " svc ", proxy_password: "P@ss:w%rd!", proxy_bypass: " .corp.example.com " },
    })
    expect(res.status).toBe(200)
    expect(encryptSecretMock).toHaveBeenCalledWith("P@ss:w%rd!")
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update).toMatchObject({ proxyUrl: "http://proxy.corp:3128", proxyUsername: "svc", proxyBypass: ".corp.example.com", proxyPasswordEnc: "enc:pw" })
    expect(arg.create.proxyPasswordEnc).toBe("enc:pw")
    const audited = auditMock.mock.calls.find(c => c[0]?.resourceType === "oidc_config")?.[0]
    expect(audited.details).toMatchObject({ proxy_url: "http://proxy.corp:3128", proxyPasswordChanged: true })
    expect(JSON.stringify(auditMock.mock.calls)).not.toContain("P@ss")
  })

  it("keeps the saved proxy password when the field is left blank", async () => {
    const { PUT } = await importRoute()
    await callRoute(PUT as any, { method: "PUT", body: { ...base, proxy_url: "http://proxy.corp:3128", proxy_username: "svc", proxy_password: "" } })
    const arg = upsertMock.mock.calls[0][0]
    expect(arg.update.proxyUsername).toBe("svc")
    expect("proxyPasswordEnc" in arg.update).toBe(false)
    expect(encryptSecretMock).not.toHaveBeenCalled()
  })

  it("drops the credentials when the proxy URL or the username is cleared", async () => {
    const { PUT } = await importRoute()
    await callRoute(PUT as any, { method: "PUT", body: { ...base, proxy_url: "", proxy_username: "svc", proxy_password: "pw" } })
    let arg = upsertMock.mock.calls[0][0]
    expect(arg.update).toMatchObject({ proxyUrl: null, proxyUsername: null, proxyPasswordEnc: null })
    expect(encryptSecretMock).not.toHaveBeenCalled()

    await callRoute(PUT as any, { method: "PUT", body: { ...base, proxy_url: "http://proxy.corp:3128", proxy_username: "  " } })
    arg = upsertMock.mock.calls[1][0]
    expect(arg.update).toMatchObject({ proxyUrl: "http://proxy.corp:3128", proxyUsername: null, proxyPasswordEnc: null })
  })

  it.each([
    ["http://user:pw@proxy.corp:3128", /username and password fields/],
    ["socks5://proxy.corp:1080", /only http/],
    ["not a url", /Invalid proxy URL/],
  ])("rejects %s without saving", async (proxy_url, message) => {
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: { ...base, proxy_url } })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toMatch(message)
    expect(upsertMock).not.toHaveBeenCalled()
  })
})

// ─── Provider role catalogue (ui#1336) ──────────────────────────────────────

describe("PUT /api/v1/auth/oidc: the mapping obeys the assignment rules", () => {
  const validBody = { enabled: true, issuer_url: "https://idp.example.com", client_id: "cid" }
  const custom = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: id, isSystem: false, tenantId: "default", audience: null, publishAll: false, publications: [], permissions: [], ...over,
  })
  const put = async (grants: any[]) => {
    normalizeGroupGrantMappingMock.mockReturnValue(grants)
    tenantFindManyMock.mockResolvedValue([{ id: "t_acme" }, { id: "default" }])
    const { PUT } = await importRoute()
    return callRoute(PUT as any, { method: "PUT", body: validBody })
  }

  it("refuses a provider-only system role in a customer tenant", async () => {
    const res = await put([{ group: "ops", tenantId: "t_acme", vdcId: null, role: "operator" }])
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toBe("role_operator can only be mapped in the provider tenant")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("refuses a custom role that is not published to the tenant", async () => {
    roleFindManyMock.mockResolvedValue([custom("role_ops")])
    const res = await put([{ group: "ops", tenantId: "t_acme", vdcId: null, role: "role_ops" }])
    expect((await readJson<any>(res)).error).toBe("role_ops is not published to tenant t_acme")
  })

  it("accepts a role published to the tenant, and every published tenant for a catalogue role", async () => {
    roleFindManyMock.mockResolvedValue([custom("role_sd", { audience: "service_desk", publishAll: true })])
    expect((await put([{ group: "sd", tenantId: "t_acme", vdcId: null, role: "role_sd" }])).status).toBe(200)
    expect((await put([{ group: "sd", tenantId: "*", vdcId: null, role: "role_sd" }])).status).toBe(200)
  })

  it("keeps every published tenant to catalogue roles, without a vDC", async () => {
    roleFindManyMock.mockResolvedValue([custom("role_ops")])
    expect((await readJson<any>(await put([{ group: "g", tenantId: "*", vdcId: null, role: "role_ops" }]))).error)
      .toBe("role_ops is not published to tenants, it cannot target every published tenant")
    expect((await readJson<any>(await put([{ group: "g", tenantId: "*", vdcId: "vdc_1", role: "role_ops" }]))).error)
      .toBe("A mapping to every published tenant cannot name a vDC")
  })

  it("keeps NIC identity rights to a super admin", async () => {
    roleFindManyMock.mockResolvedValue([custom("role_nic", { permissions: [{ permissionId: "vm.config.nic.vlan" }] })])
    getRBACContextMock.mockResolvedValue({ userId: "u2", isAdmin: false, tenantId: "default" })
    const res = await put([{ group: "net", tenantId: "default", vdcId: null, role: "role_nic" }])
    expect(res.status).toBe(403)
    getRBACContextMock.mockResolvedValue({ userId: "u1", isAdmin: true, tenantId: "default" })
    expect((await put([{ group: "net", tenantId: "default", vdcId: null, role: "role_nic" }])).status).toBe(200)
  })

  it("leaves an unknown role to the login sync", async () => {
    roleFindManyMock.mockResolvedValue([])
    expect((await put([{ group: "g", tenantId: "t_acme", vdcId: null, role: "role_gone" }])).status).toBe(200)
  })
})

describe("PUT /api/v1/auth/oidc: the saved secrets and their servers", () => {
  const saved = {
    issuerUrl: "https://idp.example.com/realm", tokenUrl: null, clientSecretEnc: "enc:cs",
    proxyUrl: "http://proxy.corp:3128", proxyUsername: "svc", proxyPasswordEnc: "enc:pw",
  }
  const form = {
    enabled: true, issuer_url: saved.issuerUrl, client_id: "cid", proxy_url: saved.proxyUrl, proxy_username: "svc",
  }
  const put = async (change: Record<string, unknown>) => {
    const { PUT } = await importRoute()
    return callRoute(PUT as any, { method: "PUT", body: { ...form, ...change } })
  }

  beforeEach(() => {
    findUniqueMock.mockResolvedValue(saved)
    encryptSecretMock.mockImplementation((v: string) => `enc:${v}`)
  })

  it("keeps them while the addresses stay on the same servers", async () => {
    expect((await put({ issuer_url: "https://idp.example.com/other", token_url: "https://idp.example.com/token" })).status).toBe(200)
    const { update } = upsertMock.mock.calls[0][0]
    expect("clientSecretEnc" in update).toBe(false)
    expect("proxyPasswordEnc" in update).toBe(false)
  })

  it.each([
    ["the issuer", { issuer_url: "https://other.example" }, { client_secret: "typed" }],
    ["the token endpoint", { token_url: "https://other.example/token" }, { client_secret: "typed" }],
    ["the proxy", { proxy_url: "http://other.example:3128" }, { proxy_password: "typed" }],
  ])("asks for the secret again when %s moves to another server", async (_what, change, typed) => {
    const res = await put(change)
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).code).toBe("secret_retype_required")
    expect(upsertMock).not.toHaveBeenCalled()

    expect((await put({ ...change, ...typed })).status).toBe(200)
  })

  it("drops the client secret with the last address", async () => {
    expect((await put({ enabled: false, issuer_url: "" })).status).toBe(200)
    expect(upsertMock.mock.calls[0][0].update.clientSecretEnc).toBeNull()
  })
})

describe("scoped and pattern mapping rows (roadmap#59)", () => {
  const row = { group: "vm-*", tenant: "default", vdc: "", role: "role_vm_user", pattern: true, scope: "tag", target: "*" }
  const payload = (mapping: unknown) => ({ enabled: true, issuer_url: "https://idp.example.com", client_id: "pxc", client_secret: "s", group_role_mapping: mapping })

  it("hands the row back with its scope and its pattern", async () => {
    const { tenant: _tenant, vdc: _vdc, ...rest } = row
    normalizeGroupGrantMappingMock.mockReturnValue([{ ...rest, tenantId: "default", vdcId: null }])
    findUniqueMock.mockResolvedValue({ enabled: true, groupRoleMapping: [row] })
    const { GET } = await importRoute()
    const { data } = await readJson<any>(await callRoute(GET as any, { method: "GET" }))
    expect(JSON.parse(data.group_role_mapping)).toEqual([row])
  })

  it("refuses an invalid row with the reason, and saves nothing", async () => {
    const { PUT } = await importRoute()
    const res = await callRoute(PUT as any, { method: "PUT", body: payload([{ ...row, group: "vm-*-*" }]) })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toContain("exactly one *")
    expect(upsertMock).not.toHaveBeenCalled()
  })
})
