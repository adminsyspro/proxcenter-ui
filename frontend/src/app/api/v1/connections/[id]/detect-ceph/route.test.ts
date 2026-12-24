import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/ceph/tenantGuard", () => ({ denyIaasTenantCeph: async () => null }))
vi.mock("@/lib/rbac", () => ({
  checkPermission: vi.fn(async () => null),
  PERMISSIONS: { CONNECTION_MANAGE: "connection.manage" },
}))
vi.mock("@/lib/audit/withAudit", () => ({ withAudit: (_opts: unknown, handler: unknown) => handler }))
vi.mock("@/lib/crypto/secret", () => ({ decryptSecret: (v: string) => `plain:${v}` }))
vi.mock("@/lib/proxmox/tlsTrust", () => ({ TLS_TRUST_SELECT: {}, tlsTrustFromRow: () => null }))
const findUnique = vi.fn()
const update = vi.fn()
// Whose client is picked is covered by lib/connections/ownerPrisma.routes.db.test.ts.
vi.mock("@/lib/connections/ownerPrisma", async () => ({ getConnectionOwnerPrisma: (await import("@/lib/tenant")).getSessionPrisma }))
vi.mock("@/lib/tenant", () => ({ getSessionPrisma: async () => ({ connection: { findUnique, update } }) }))
const pveFetch = vi.fn()
vi.mock("@/lib/proxmox/client", () => ({ pveFetch: (...args: unknown[]) => pveFetch(...args) }))

import { POST } from "./route"
import { callRoute, readJson } from "@/__tests__/setup/route-test"

/*
   ui#1617: Ceph is detected on a node that has ceph-mon. Asked on a Ceph
   client node listed first, the status read is refused and the cluster was
   recorded without Ceph, which hides its Ceph pages.
*/

const ROW = { type: "pve", baseUrl: "https://h", apiTokenEnc: "enc", insecureTLS: true, hasCeph: false }

function clientFirst(withMon: string[]) {
  pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
    if (path === "/nodes") return [{ node: "edge01", status: "online" }, { node: "pve1", status: "online" }]
    if (path === "/cluster/ceph/metadata?scope=versions") return { node: Object.fromEntries(withMon.map(n => [n, {}])) }
    if (path === "/nodes/edge01/ceph/status") throw new Error("PVE 500: binary not installed: /usr/bin/ceph-mon")
    if (path === "/nodes/pve1/ceph/status") return { health: { status: "HEALTH_OK" } }
    throw new Error(`unexpected ${path}`)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  findUnique.mockResolvedValue(ROW)
})

describe("POST /api/v1/connections/[id]/detect-ceph", () => {
  it("finds Ceph through a node with ceph-mon, not through the client node listed first, and records it", async () => {
    clientFirst(["pve1"])
    const res = await callRoute(POST, { params: { id: "c1" }, method: "POST" })
    expect(await readJson<any>(res)).toEqual({ data: { hasCeph: true } })
    expect(update).toHaveBeenCalledWith({ where: { id: "c1" }, data: { hasCeph: true } })
    expect(pveFetch.mock.calls.map(([, p]) => p)).not.toContain("/nodes/edge01/ceph/status")
  })

  it("records no Ceph when the nodes cannot be listed, and leaves an unchanged value alone", async () => {
    findUnique.mockResolvedValue({ ...ROW, hasCeph: true })
    pveFetch.mockRejectedValue(new Error("fetch failed"))
    expect(await readJson<any>(await callRoute(POST, { params: { id: "c1" }, method: "POST" }))).toEqual({ data: { hasCeph: false } })
    expect(update).toHaveBeenCalledWith({ where: { id: "c1" }, data: { hasCeph: false } })

    vi.clearAllMocks()
    findUnique.mockResolvedValue({ ...ROW, hasCeph: true })
    clientFirst(["pve1"])
    await callRoute(POST, { params: { id: "c1" }, method: "POST" })
    expect(update).not.toHaveBeenCalled()
  })

  it("404 for an unknown connection, 400 for a connection that is not PVE", async () => {
    findUnique.mockResolvedValue(null)
    expect((await callRoute(POST, { params: { id: "c1" }, method: "POST" })).status).toBe(404)
    findUnique.mockResolvedValue({ ...ROW, type: "pbs" })
    expect((await callRoute(POST, { params: { id: "c1" }, method: "POST" })).status).toBe(400)
  })
})
