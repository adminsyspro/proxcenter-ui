/**
 * Tests for the singleton LDAP config route, focused on the CA certificate
 * added for issue #981: it must survive a round trip to the form, be refused
 * when it is not a PEM bundle, and clear itself when the field is emptied.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { callRoute, readJson } from "@/__tests__/setup/route-test"

const requireProviderAdminMock = vi.fn()
const getRBACContextMock = vi.fn()
const findUniqueMock = vi.fn()
const upsertMock = vi.fn()
const auditMock = vi.fn()

vi.mock("@/lib/rbac", () => ({
  getRBACContext: getRBACContextMock,
  PERMISSIONS: { ADMIN_SETTINGS: "admin.settings" },
}))

// Provider-only route: requireProviderAdmin stands for the tenant gate AND
// admin.settings, so one mock covers both.
vi.mock("@/lib/tenant/providerGuard", () => ({ requireProviderAdmin: requireProviderAdminMock }))

vi.mock("@/lib/db/prisma", () => ({
  prisma: { ldapConfig: { findUnique: findUniqueMock, upsert: upsertMock } },
}))

vi.mock("@/lib/crypto/secret", () => ({ encryptSecret: (v: string) => `enc:${v}` }))

vi.mock("@/lib/audit", () => ({ audit: auditMock }))

const savedRow = {
  enabled: true,
  url: "ldaps://dc.example.org:636",
  bindDn: "cn=admin,dc=example,dc=org",
  bindPasswordEnc: "enc:secret",
  baseDn: "dc=example,dc=org",
  userFilter: "(uid={{username}})",
  emailAttribute: "mail",
  nameAttribute: "cn",
  tlsInsecure: false,
  caCert: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
  groupAttribute: "memberOf",
  groupRoleMapping: {},
  defaultRole: "role_viewer",
  requireGroup: false,
  allowedGroups: [],
}

function body(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    url: "ldaps://dc.example.org:636",
    base_dn: "dc=example,dc=org",
    ...overrides,
  }
}

async function routes() {
  return await import("../route")
}

beforeEach(() => {
  vi.clearAllMocks()
  requireProviderAdminMock.mockResolvedValue(null)
  getRBACContextMock.mockResolvedValue({ userId: "u1", isAdmin: true, tenantId: "default" })
  findUniqueMock.mockResolvedValue(null)
  upsertMock.mockResolvedValue({})
})

describe("GET /api/v1/auth/ldap", () => {
  it("exposes an empty CA certificate when nothing is configured yet", async () => {
    const { GET } = await routes()
    const res = await callRoute(GET as any, { method: "GET" })
    const data = (await readJson<any>(res)).data
    expect(data.ca_cert).toBe("")
  })

  it("returns the stored CA certificate, unlike the bind password", async () => {
    findUniqueMock.mockResolvedValue(savedRow)
    const { GET } = await routes()
    const res = await callRoute(GET as any, { method: "GET" })
    const data = (await readJson<any>(res)).data
    expect(data.ca_cert).toBe(savedRow.caCert)
    expect(data.hasBindPassword).toBe(true)
    expect(data).not.toHaveProperty("bind_password")
  })
})

describe("PUT /api/v1/auth/ldap", () => {
  it("persists a pasted PEM bundle, trimmed", async () => {
    const { PUT } = await routes()
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ ca_cert: `\n${pem}\n  ` }) })
    expect(res.status).toBe(200)
    expect(upsertMock).toHaveBeenCalledTimes(1)
    const call = upsertMock.mock.calls[0][0]
    expect(call.update.caCert).toBe(pem)
    expect(call.create.caCert).toBe(pem)
  })

  it("stores null when the field is left empty, so the system store is used again", async () => {
    const { PUT } = await routes()
    await callRoute(PUT as any, { method: "PUT", body: body({ ca_cert: "   " }) })
    expect(upsertMock.mock.calls[0][0].update.caCert).toBeNull()
  })

  it("refuses a value that is not a PEM bundle without touching the database", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ ca_cert: "just a string" }) })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toMatch(/PEM/)
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("records in the audit trail whether a CA certificate is in use, never its content", async () => {
    const { PUT } = await routes()
    const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"
    await callRoute(PUT as any, { method: "PUT", body: body({ ca_cert: pem }) })
    const details = auditMock.mock.calls[0][0].details
    expect(details.caCert).toBe(true)
    expect(JSON.stringify(details)).not.toContain("BEGIN CERTIFICATE")
  })

  it("still refuses a configuration enabled without a URL", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ url: "" }) })
    expect(res.status).toBe(400)
    expect(upsertMock).not.toHaveBeenCalled()
  })
})

describe("/api/v1/auth/ldap English messages", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("GET answers 'Server error' when the lookup throws without a message", async () => {
    findUniqueMock.mockRejectedValue({})
    const { GET } = await routes()
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(500)
    expect((await readJson<any>(res)).error).toBe("Server error")
  })

  it("PUT answers 'LDAP URL is required'", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ url: "" }) })
    expect((await readJson<any>(res)).error).toBe("LDAP URL is required")
  })

  it("PUT answers 'Base DN is required'", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ base_dn: "" }) })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toBe("Base DN is required")
  })

  it("PUT explains the expected PEM format", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ ca_cert: "not a cert" }) })
    expect((await readJson<any>(res)).error).toBe(
      "The CA certificate must be in PEM format (-----BEGIN CERTIFICATE-----)",
    )
  })

  it("PUT names the resource 'LDAP configuration' in the audit trail", async () => {
    const { PUT } = await routes()
    await callRoute(PUT as any, { method: "PUT", body: body() })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ resourceName: "LDAP configuration" }))
  })

  it("PUT answers 'Server error' when the upsert throws without a message", async () => {
    upsertMock.mockRejectedValue({})
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body() })
    expect(res.status).toBe(500)
    expect((await readJson<any>(res)).error).toBe("Server error")
  })
})

describe("/api/v1/auth/ldap provider tenant and protected roles", () => {
  it("never reads or writes the row when the provider guard refuses (customer tenant admin)", async () => {
    requireProviderAdminMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "This operation is only available from the provider tenant" }), { status: 403 }),
    )
    const { GET, PUT } = await routes()
    expect((await callRoute(GET as any, { method: "GET" })).status).toBe(403)
    expect((await callRoute(PUT as any, { method: "PUT", body: body() })).status).toBe(403)
    expect(requireProviderAdminMock).toHaveBeenCalledWith("admin.settings")
    expect(findUniqueMock).not.toHaveBeenCalled()
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("refuses a protected default role or mapping target from a provider admin who is not super admin", async () => {
    getRBACContextMock.mockResolvedValue({ userId: "u2", isAdmin: false, tenantId: "default" })
    const { PUT } = await routes()

    const res = await callRoute(PUT as any, { method: "PUT", body: body({ default_role: "role_super_admin" }) })
    expect(res.status).toBe(403)
    expect((await readJson<any>(res)).error).toBe(
      "Only a super admin can set role_super_admin as the LDAP default role or a group mapping target",
    )

    const mapped = await callRoute(PUT as any, {
      method: "PUT",
      body: body({ group_role_mapping: [{ group: "CN=Admins", role: "provider_admin" }] }),
    })
    expect(mapped.status).toBe(403)
    expect((await readJson<any>(mapped)).error).toContain("role_provider_admin")
    expect(upsertMock).not.toHaveBeenCalled()
  })

  it("lets a super admin map a group to role_super_admin", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: body({ group_role_mapping: [{ group: "CN=Admins", role: "role_super_admin" }] }),
    })
    expect(res.status).toBe(200)
    expect(upsertMock.mock.calls[0][0].update.groupRoleMapping).toEqual([{ group: "CN=Admins", role: "role_super_admin" }])
  })

  it("does not consult the caller's roles for an ordinary mapping", async () => {
    getRBACContextMock.mockResolvedValue({ userId: "u2", isAdmin: false, tenantId: "default" })
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, {
      method: "PUT",
      body: body({ default_role: "role_viewer", group_role_mapping: [{ group: "ops", role: "role_operator" }] }),
    })
    expect(res.status).toBe(200)
    expect(getRBACContextMock).not.toHaveBeenCalled()
  })
})

describe("PUT /api/v1/auth/ldap: the saved bind password and the server", () => {
  const unchanged = { bind_dn: savedRow.bindDn, ca_cert: savedRow.caCert }

  beforeEach(() => {
    findUniqueMock.mockResolvedValue(savedRow)
  })

  it("keeps it for the server it was saved for", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ ...unchanged, url: "ldaps://DC.example.org" }) })
    expect(res.status).toBe(200)
    expect("bindPasswordEnc" in upsertMock.mock.calls[0][0].update).toBe(false)
  })

  it.each([
    ["another host", { url: "ldaps://other.example:636" }],
    ["a plain connection", { url: "ldap://dc.example.org:636" }],
    ["certificate checks turned off", { tls_insecure: true }],
    ["another certificate authority", { ca_cert: "-----BEGIN CERTIFICATE-----\nOTHER\n-----END CERTIFICATE-----" }],
  ])("asks for it again for %s", async (_what, change) => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ ...unchanged, ...change }) })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).code).toBe("secret_retype_required")
    expect(upsertMock).not.toHaveBeenCalled()

    const typed = await callRoute(PUT as any, { method: "PUT", body: body({ ...unchanged, ...change, bind_password: "typed" }) })
    expect(typed.status).toBe(200)
    expect(upsertMock.mock.calls[0][0].update.bindPasswordEnc).toBe("enc:typed")
  })

  it("drops it when the server changes and no account binds any more", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT as any, { method: "PUT", body: body({ url: "ldap://other.example", bind_dn: "" }) })
    expect(res.status).toBe(200)
    expect(upsertMock.mock.calls[0][0].update.bindPasswordEnc).toBeNull()
  })
})

describe("scoped and pattern mapping rows (roadmap#59)", () => {
  const row = { group: "vm-*", pattern: true, role: "role_vm_user", scope: "tag", target: "*" }

  beforeEach(() => {
    vi.clearAllMocks()
    requireProviderAdminMock.mockResolvedValue(null)
    findUniqueMock.mockResolvedValue(null)
  })

  it("stores the row and the strategy, and hands both back", async () => {
    const { PUT, GET } = await routes()
    const res = await callRoute(PUT, { method: "PUT", body: body({ group_role_mapping: JSON.stringify([row]), group_mapping_strategy: "cumulative" }) })
    expect(res.status).toBe(200)
    const saved = upsertMock.mock.calls[0][0].update
    expect(saved).toMatchObject({ groupRoleMapping: [row], groupMappingStrategy: "cumulative" })

    findUniqueMock.mockResolvedValue({ ...savedRow, ...saved })
    const { data } = await readJson<any>(await callRoute(GET))
    expect(JSON.parse(data.group_role_mapping)).toEqual([row])
    expect(data.group_mapping_strategy).toBe("cumulative")
  })

  it("keeps the stored strategy when an older client does not send one", async () => {
    const { PUT } = await routes()
    await callRoute(PUT, { method: "PUT", body: body() })
    expect(upsertMock.mock.calls[0][0].update).not.toHaveProperty("groupMappingStrategy")
  })

  it("refuses a scope without a target rather than dropping the row", async () => {
    const { PUT } = await routes()
    const res = await callRoute(PUT, { method: "PUT", body: body({ group_role_mapping: [{ ...row, target: " " }] }) })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res)).error).toContain("needs a target")
    expect(upsertMock).not.toHaveBeenCalled()
  })
})
