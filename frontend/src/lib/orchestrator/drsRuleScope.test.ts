import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  getCurrentTenantId: vi.fn(),
  getTenantConnectionIds: vi.fn(),
  requireProviderTenant: vi.fn(),
  ownedFindMany: vi.fn(),
  rbacScope: vi.fn(),
}))

vi.mock("@/lib/tenant", () => ({
  getCurrentTenantId: h.getCurrentTenantId,
  getTenantConnectionIds: h.getTenantConnectionIds,
  getSessionPrisma: async () => ({ connection: { findMany: h.ownedFindMany } }),
  requireProviderTenant: h.requireProviderTenant,
}))

vi.mock("@/lib/rbac", () => ({ getCurrentRbacInfraScope: h.rbacScope }))

import { drsConnectionIds, isTenantRuleConnection, mayActOnDrsRule, seesUnboundDrsRules } from "./drsRuleScope"

const VIEW = "automation.view"
const FORBIDDEN = new Response(null, { status: 403 })
const client = (rules: unknown) => ({ getRules: async () => ({ data: rules }) })

beforeEach(() => {
  h.getCurrentTenantId.mockReset().mockResolvedValue("default")
  h.getTenantConnectionIds.mockReset().mockResolvedValue(new Set(["prod", "dr", "msp-own"]))
  h.requireProviderTenant.mockReset().mockResolvedValue(null)
  h.rbacScope.mockReset().mockResolvedValue(null)
  h.ownedFindMany.mockReset().mockResolvedValue([{ id: "msp-own" }])
})

describe("drsConnectionIds", () => {
  it("is the whole fleet for the provider", async () => {
    expect(await drsConnectionIds(VIEW)).toEqual(new Set(["prod", "dr", "msp-own"]))
    expect(h.ownedFindMany).not.toHaveBeenCalled()
  })

  it("is the owned connections only for another tenant, never its vDC bindings", async () => {
    h.getCurrentTenantId.mockResolvedValue("msp-1")

    expect(await drsConnectionIds(VIEW)).toEqual(new Set(["msp-own"]))
    expect(h.getTenantConnectionIds).not.toHaveBeenCalled()
  })
})

describe("isTenantRuleConnection", () => {
  it("refuses an empty or non-string connection", async () => {
    expect(await isTenantRuleConnection("", VIEW)).toBe(false)
    expect(await isTenantRuleConnection(undefined, VIEW)).toBe(false)
    expect(await isTenantRuleConnection(42, VIEW)).toBe(false)
  })

  it("accepts an owned connection and refuses a vDC-bound provider one", async () => {
    h.getCurrentTenantId.mockResolvedValue("msp-1")

    expect(await isTenantRuleConnection("msp-own", VIEW)).toBe(true)
    expect(await isTenantRuleConnection("prod", VIEW)).toBe(false)
  })
})

describe("mayActOnDrsRule", () => {
  it("lets an unknown id through for the orchestrator to answer", async () => {
    expect(await mayActOnDrsRule(client([]), "nope", VIEW)).toBe(true)
    expect(await mayActOnDrsRule(client(null), "nope", VIEW)).toBe(true)
  })

  it("follows the rule's connection", async () => {
    h.getCurrentTenantId.mockResolvedValue("msp-1")
    const rules = [{ id: "r1", connection_id: "prod" }, { id: "r2", connection_id: "msp-own" }]

    expect(await mayActOnDrsRule(client(rules), "r1", VIEW)).toBe(false)
    expect(await mayActOnDrsRule(client(rules), "r2", VIEW)).toBe(true)
  })

  it("leaves a connection-less rule to the provider tenant", async () => {
    const rules = [{ id: "r0", connection_id: "" }]

    expect(await mayActOnDrsRule(client(rules), "r0", VIEW)).toBe(true)
    h.requireProviderTenant.mockResolvedValue(FORBIDDEN)
    expect(await mayActOnDrsRule(client(rules), "r0", VIEW)).toBe(false)
  })
})

describe("a caller whose permission is limited to one cluster", () => {
  beforeEach(() => {
    h.rbacScope.mockResolvedValue({ fullConnections: new Set(["dr"]), nodesByConnection: new Map(), guestDerived: false })
  })

  it("reaches the rules of that cluster only", async () => {
    expect(await drsConnectionIds(VIEW)).toEqual(new Set(["dr"]))
    expect(h.rbacScope).toHaveBeenCalledWith(VIEW)
    expect(await isTenantRuleConnection("dr", VIEW)).toBe(true)
    expect(await isTenantRuleConnection("prod", VIEW)).toBe(false)
    expect(await mayActOnDrsRule(client([{ id: "r1", connection_id: "prod" }]) as any, "r1", VIEW)).toBe(false)
    expect(await mayActOnDrsRule(client([{ id: "r1", connection_id: "dr" }]) as any, "r1", VIEW)).toBe(true)
  })

  it("does not reach a rule bound to no cluster", async () => {
    expect(await seesUnboundDrsRules(VIEW)).toBe(false)
    expect(await mayActOnDrsRule(client([{ id: "r1", connection_id: "" }]) as any, "r1", VIEW)).toBe(false)
  })
})
