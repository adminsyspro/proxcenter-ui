import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/ceph/tenantGuard", () => ({ denyIaasTenantCeph: async () => null }))
const checkPermission = vi.fn(async () => null)
vi.mock("@/lib/rbac", () => ({
  checkPermission: (...a: unknown[]) => checkPermission(...(a as [])),
  PERMISSIONS: { CONNECTION_VIEW: "connection.view" },
}))
vi.mock("@/lib/connections/getConnection", () => ({
  getConnectionById: vi.fn(async () => ({ id: "c1", baseUrl: "https://h", apiToken: "t" })),
}))
const pveFetch = vi.fn()
vi.mock("@/lib/proxmox/client", () => ({
  pveFetch: (...args: unknown[]) => pveFetch(...args),
}))

import { GET } from "./route"
import { callRoute, readJson } from "@/__tests__/setup/route-test"

/*
   ui#1450: the Logs tab of the Ceph cockpit. PVE serves the cluster log of a
   node by line ranges; the route reads the total, then the last 500 lines.
*/

const LINE = (n: number) => ({ n, t: `2026-11-28T17:48:${String(n % 60).padStart(2, "0")}.1+0100 mon.pve1 (mon.0) ${n} : cluster [INF] line ${n}` })

beforeEach(() => {
  vi.clearAllMocks()
  pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
    if (path === "/nodes") return [{ node: "pve3", status: "online" }, { node: "pve1", status: "online" }, { node: "pve2", status: "offline" }]
    if (path.includes("/ceph/log?start=0&limit=1")) return { total: 1993, data: [LINE(1)] }
    if (path.includes("/ceph/log?start=1493&limit=500")) return { total: 1993, data: [LINE(1992), LINE(1993)] }
    throw new Error(`unexpected ${path}`)
  })
})

describe("GET /api/v1/connections/[id]/ceph/log", () => {
  it("reads the last lines of the first online node by name, and lists the online nodes", async () => {
    const res = await callRoute(GET, { params: { id: "c1" } })
    expect(res.status).toBe(200)
    const json = await readJson<any>(res)
    expect(json.data.node).toBe("pve1")
    expect(json.data.nodes).toEqual(["pve1", "pve3"])
    expect(json.data.total).toBe(1993)
    expect(json.data.entries.map((e: any) => [e.n, e.level, e.message])).toEqual([[1992, "INF", "line 1992"], [1993, "INF", "line 1993"]])
    expect(pveFetch).toHaveBeenCalledWith(expect.anything(), "/nodes/pve1/ceph/log?start=1493&limit=500", {}, { envelope: true })
    expect(checkPermission).toHaveBeenCalledWith("connection.view", "connection", "c1")
  })

  it("reads the node asked for without listing the nodes again: two PVE reads per refresh", async () => {
    const res = await callRoute(GET, { params: { id: "c1" }, searchParams: { node: "pve3" } })
    expect(res.status).toBe(200)
    const json = await readJson<any>(res)
    expect(json.data.node).toBe("pve3")
    expect(json.data.nodes).toBeUndefined()
    expect(pveFetch.mock.calls.map(([, p]) => p)).toEqual(["/nodes/pve3/ceph/log?start=0&limit=1", "/nodes/pve3/ceph/log?start=1493&limit=500"])
  })

  it("refuses a node name that cannot be one, before any PVE call", async () => {
    for (const node of ["../cluster", "pve 1", ""]) {
      const res = await callRoute(GET, { params: { id: "c1" }, searchParams: { node } })
      expect(res.status).toBe(400)
    }
    expect(pveFetch).not.toHaveBeenCalled()
  })
})
