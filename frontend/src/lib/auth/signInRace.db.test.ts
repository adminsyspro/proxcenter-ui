/**
 * A local sign-in that overlaps a reset of the account: the password it
 * checked is gone when its session would open, so none opens, and the refresh
 * of an old hash never brings the password back (real rows, real callbacks).
 */
import { inspect } from "node:util"

import { beforeEach, describe, expect, it, vi } from "vitest"

import { prismaTest, truncate } from "../../__tests__/setup/prisma-test"

const m = vi.hoisted(() => ({ hash: vi.fn(), needsRehash: vi.fn() }))

vi.mock("@/lib/db/prisma", () => ({ prisma: prismaTest }))
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => "id") }))
vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("./oidc", () => ({ getOidcConfig: async () => null, isOidcEnabled: async () => false }))
vi.mock("./password", async io => ({
  ...(await io<typeof import("./password")>()),
  verifyPassword: async (plain: string, stored: string) => stored === `h:${plain}`,
  hashPassword: m.hash,
  needsRehash: m.needsRehash,
}))
vi.mock("./loginLockout", () => ({
  beginLoginAttempt: vi.fn().mockResolvedValue({ locked: false, fail: vi.fn(), succeed: vi.fn() }),
}))

const { authOptions } = await import("./config")

const now = new Date()
const authorize = () => {
  const p = (authOptions.providers as any[]).find(x => (x.options?.id ?? x.id) === "credentials")
  return p.options.authorize.call(p.options, { email: "u1@acme.example", password: "pw" }, { headers: {} })
}
const openSession = (user: unknown) =>
  (authOptions.callbacks as any).jwt({ token: {}, user, account: { provider: "credentials" } })
const reset = () => prismaTest.user.update({ where: { id: "u1" }, data: { password: null } })
const password = async () => (await prismaTest.user.findUniqueOrThrow({ where: { id: "u1" } })).password

beforeEach(async () => {
  vi.clearAllMocks()
  m.needsRehash.mockReturnValue(false)
  m.hash.mockResolvedValue("h2:pw")
  await truncate(["rbac_user_roles", "user_tenants", "sessions", "users"])
  await prismaTest.tenant.upsert({ where: { id: "t-acme" }, update: {}, create: { id: "t-acme", slug: "t-acme", name: "t-acme", operatingModel: "msp", createdAt: now, updatedAt: now } })
  await prismaTest.user.create({ data: { id: "u1", tenantId: "t-acme", email: "u1@acme.example", password: "h:pw", authProvider: "credentials", createdAt: now, updatedAt: now } })
  await prismaTest.userTenant.create({ data: { userId: "u1", tenantId: "t-acme", isDefault: true, joinedAt: now } })
})

describe("a local sign-in", () => {
  it("opens its session when nothing changed, also after its hash was refreshed", async () => {
    expect((await openSession(await authorize())).sid).toBeTruthy()
    m.needsRehash.mockReturnValue(true)
    expect((await openSession(await authorize())).sid).toBeTruthy()
    expect(await password()).toBe("h2:pw")
  })

  it("opens none once the password it checked was reset", async () => {
    const user = await authorize()
    await reset()
    expect((await openSession(user)).sid).toBeUndefined()
    expect(await prismaTest.session.count()).toBe(0)
  })

  it("opens none once the password it checked was replaced by another", async () => {
    const user = await authorize()
    await prismaTest.user.update({ where: { id: "u1" }, data: { password: "h:other" } })
    expect((await openSession(user)).sid).toBeUndefined()
    expect(await prismaTest.session.count()).toBe(0)
  })

  it("opens none once the account was disabled", async () => {
    const user = await authorize()
    await prismaTest.user.update({ where: { id: "u1" }, data: { enabled: false } })
    expect((await openSession(user)).sid).toBeUndefined()
  })

  it("does not bring the password back while it refreshes an old hash", async () => {
    m.needsRehash.mockReturnValue(true)
    m.hash.mockImplementation(async () => { await reset(); return "h2:pw" })
    await expect(authorize()).rejects.toThrow("Invalid credentials")
    expect(await password()).toBeNull()
  })

  it("never shows the stored hash, in the token or in what the sign-in returns", async () => {
    const user = await authorize()
    expect(JSON.stringify(user)).not.toContain("h:pw")
    expect(inspect(user, { depth: null })).not.toContain("h:pw")
    expect(JSON.stringify(await openSession(user))).not.toContain("h:pw")
  })
})
