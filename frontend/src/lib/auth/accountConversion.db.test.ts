/**
 * An account an identity provider takes over (first OIDC or LDAP sign-in on a
 * local account) starts afresh: whoever could sign in before the takeover no
 * longer can, and holds no open session (real rows, real callbacks).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

import { prismaTest, truncate } from "../../__tests__/setup/prisma-test"

const { ldapUser, verifyTotp } = vi.hoisted(() => ({ ldapUser: vi.fn(), verifyTotp: vi.fn() }))

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaTest }))
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => "id") }))
vi.mock("./ldap", () => ({
  isLdapEnabled: vi.fn().mockResolvedValue(true),
  authenticateLdapDetailed: ldapUser,
  getLdapConfig: vi.fn().mockResolvedValue({ defaultRole: "role_viewer", allowedGroups: [], requireGroup: false }),
  resolveLdapRole: vi.fn().mockReturnValue("role_operator"),
  syncLdapRoleAssignment: vi.fn(async (_db: unknown, p: { userId: string }) => {
    await prismaTest.user.update({ where: { id: p.userId }, data: { description: "role synced" } })
  }),
}))
vi.mock("./oidc", () => ({
  getOidcConfig: vi.fn().mockResolvedValue({
    enabled: true, claimEmail: "email", claimName: "name", requireVerifiedEmail: true, idpVerifiesEmail: false,
  }),
  isOidcEnabled: async () => true,
  holdsMappedGroup: () => true,
  oidcSeedRoleId: vi.fn(),
  syncOidcRoleAssignment: vi.fn(),
}))
vi.mock("./loginLockout", () => ({
  beginLoginAttempt: vi.fn().mockResolvedValue({ locked: false, fail: vi.fn(), succeed: vi.fn() }),
}))
vi.mock("./verify-second-factor", () => ({ verifyTotpOrRecovery: verifyTotp }))
vi.mock("./totpThrottle", () => ({
  withTotpThrottle: async (_u: string, _c: string, verify: () => Promise<boolean>) => ((await verify()) ? "ok" : "invalid"),
}))

const { authOptions } = await import("./config")

const EMAIL = "new.admin@provider.example"
const now = new Date()

function ldapSignIn(totpCode?: string) {
  const p = (authOptions.providers as any[]).find(x => (x.options?.id ?? x.id) === "ldap")
  return p.options.authorize.call(p.options, { username: "new.admin", password: "pw", totpCode }, { headers: {} })
}
function oidcSignIn() {
  return (authOptions.callbacks as any).signIn({
    user: { id: "sub-1" }, account: { provider: "oidc" },
    profile: { sub: "sub-1", email: EMAIL, name: "New Admin", email_verified: true },
  })
}

async function account(data: Record<string, unknown> = {}) {
  await prismaTest.user.create({
    data: { id: "u1", tenantId: "t-acme", email: EMAIL, password: "hash", authProvider: "credentials", createdAt: now, updatedAt: now, ...data },
  })
  await prismaTest.userTenant.create({ data: { userId: "u1", tenantId: "t-acme", isDefault: true, joinedAt: now } })
  await prismaTest.session.create({ data: { id: "old-session", userId: "u1", createdAt: now, lastSeenAt: now } })
}
async function enrolled() {
  await prismaTest.user.update({ where: { id: "u1" }, data: { totpEnabled: true, totpSecretEnc: "seed", totpEnrolledAt: now } })
  await prismaTest.userTotpRecoveryCode.create({ data: { id: "rc1", userId: "u1", codeHash: "h", createdAt: now } })
}
const row = () => prismaTest.user.findUniqueOrThrow({ where: { id: "u1" } })
const sessionRevoked = async () => (await prismaTest.session.findUniqueOrThrow({ where: { id: "old-session" } })).revokedAt !== null

beforeEach(async () => {
  vi.clearAllMocks()
  await truncate(["rbac_user_roles", "user_tenants", "sessions", "users"])
  for (const [id, model] of [["default", "provider"], ["t-acme", "msp"]] as const) {
    await prismaTest.tenant.upsert({
      where: { id }, update: {},
      create: { id, slug: id, name: id, ...(id === "default" ? {} : { operatingModel: model }), createdAt: now, updatedAt: now },
    })
  }
  ldapUser.mockResolvedValue({ user: { email: EMAIL, name: "New Admin", dn: "uid=new.admin", groups: [], avatar: null } })
})

describe("first provider OIDC sign-in on a local account", () => {
  it("ends the open sessions and drops the password, the second factor and its recovery codes", async () => {
    await account()
    await enrolled()

    expect(await oidcSignIn()).toBe(true)
    expect(await row()).toMatchObject({ authProvider: "oidc", oidcSub: "sub-1", password: null, totpEnabled: false, totpSecretEnc: null })
    expect(await prismaTest.userTotpRecoveryCode.count({ where: { userId: "u1" } })).toBe(0)
    expect(await sessionRevoked()).toBe(true)
  })

  it("ends the open sessions of an account without a local password too", async () => {
    await account({ password: null })
    expect(await oidcSignIn()).toBe(true)
    expect(await sessionRevoked()).toBe(true)
  })

  it("keeps the second factor that guards an emergency password, and still ends the sessions", async () => {
    await account({ localLoginAllowed: true })
    await enrolled()

    expect(await oidcSignIn()).toBe(true)
    expect(await row()).toMatchObject({ password: "hash", totpEnabled: true, totpSecretEnc: "seed" })
    expect(await sessionRevoked()).toBe(true)
  })

  it("leaves the sessions and the second factor alone on the next sign-ins", async () => {
    await account({ password: null, authProvider: "oidc", oidcSub: "sub-1", oidcConnectionId: "default" })
    await enrolled()

    expect(await oidcSignIn()).toBe(true)
    expect(await sessionRevoked()).toBe(false)
    expect((await row()).totpEnabled).toBe(true)
  })
})

describe("first LDAP sign-in on a local account", () => {
  it("ends the open sessions and drops the password", async () => {
    await account()
    await expect(ldapSignIn()).resolves.toMatchObject({ id: "u1" })
    expect(await row()).toMatchObject({ authProvider: "ldap", password: null })
    expect(await sessionRevoked()).toBe(true)
  })

  it("writes nothing, roles included, until the second factor of the account is proven", async () => {
    await account()
    await enrolled()

    await expect(ldapSignIn()).rejects.toThrow("TOTP_REQUIRED")
    verifyTotp.mockResolvedValue(false)
    await expect(ldapSignIn("000000")).rejects.toThrow("Invalid LDAP credentials")
    expect(await row()).toMatchObject({ authProvider: "credentials", password: "hash", description: null })

    verifyTotp.mockResolvedValue(true)
    await expect(ldapSignIn("123456")).resolves.toMatchObject({ id: "u1" })
    expect(await row()).toMatchObject({ authProvider: "ldap", password: null, totpEnabled: true, description: "role synced" })
    expect(await sessionRevoked()).toBe(true)
  })

  it("leaves the sessions alone on the next sign-ins", async () => {
    await account({ password: null, authProvider: "ldap" })
    await ldapSignIn()
    expect(await sessionRevoked()).toBe(false)
  })
})
