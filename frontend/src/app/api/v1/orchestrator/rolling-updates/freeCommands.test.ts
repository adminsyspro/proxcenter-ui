/**
 * roadmap#107 (F28): ProxCenter no longer runs free-form commands on the
 * nodes. A rolling update, or its preflight, that asks for pre- or
 * post-update commands is refused before the credentials are read or the
 * orchestrator is called.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute } from "@/__tests__/setup/route-test"

const { connFindUniqueMock } = vi.hoisted(() => ({ connFindUniqueMock: vi.fn() }))

// Whose client is picked is covered by lib/connections/ownerPrisma.routes.db.test.ts.
vi.mock("@/lib/connections/ownerPrisma", async () => ({ getConnectionOwnerPrisma: (await import("@/lib/tenant")).getSessionPrisma }))
vi.mock("@/lib/tenant", () => ({
  getCurrentTenantId: vi.fn(),
  getTenantConnectionIds: vi.fn(),
  getSessionPrisma: async () => ({ connection: { findUnique: connFindUniqueMock }, managedHost: { findMany: vi.fn(async () => []) } }),
}))
vi.mock("@/lib/rbac", () => ({
  checkPermission: vi.fn().mockResolvedValue(null),
  PERMISSIONS: { AUTOMATION_VIEW: "automation.view", AUTOMATION_EXECUTE: "automation.execute" },
}))
vi.mock("@/lib/crypto/secret", () => ({ decryptSecret: (s: string) => `plain:${s}` }))
vi.mock("@/lib/orchestrator/headers", () => ({ orchestratorHeaders: (extra: Record<string, string> = {}) => extra }))

const fetchMock = vi.fn(async (..._args: any[]) => ({ ok: true, status: 200, json: async () => ({ data: {} }) }))
vi.stubGlobal("fetch", fetchMock)

beforeEach(() => {
  vi.clearAllMocks()
  connFindUniqueMock.mockResolvedValue({ sshEnabled: true, sshPort: 22, sshUser: "root", sshAuthMethod: "password", sshKeyEnc: null, sshPassEnc: "pw" })
})

describe.each([
  ["launch", "./route"],
  ["preflight", "./preflight/route"],
])("POST rolling update %s", (_label, path) => {
  it.each([
    [{ pre_update_commands: ["id"] }],
    [{ post_update_commands: ["id"] }],
    [{ pre_update_commands: "id" }],
    [{ PRE_UPDATE_COMMANDS: ["id"] }],
    [{ Post_Update_Commands: ["id"] }],
  ])("refuses free-form commands %#", async config => {
    const { POST } = await import(path)
    const res = await callRoute(POST as any, { method: "POST", body: { connection_id: "c1", config } })

    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toMatch(/no longer supported/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(connFindUniqueMock).not.toHaveBeenCalled()
  })

  it("lets an update without them through, empty lists included", async () => {
    const { POST } = await import(path)
    const res = await callRoute(POST as any, { method: "POST", body: { connection_id: "c1", config: { pre_update_commands: [], post_update_commands: [] } } })

    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
