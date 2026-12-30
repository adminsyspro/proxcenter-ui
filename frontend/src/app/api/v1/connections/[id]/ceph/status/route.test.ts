import { describe, it, expect, vi, beforeEach } from "vitest"

// Provider or MSP tenant: the IaaS Ceph gate lets the caller through (its own tests: lib/ceph/tenantGuard*.test.ts).
vi.mock("@/lib/ceph/tenantGuard", () => ({ denyIaasTenantCeph: async () => null }))
vi.mock("@/lib/rbac", () => ({
  checkPermission: vi.fn(async () => null),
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
   The cluster Ceph tab reads `_normalized.healthChecks` here. Each check
   carries its detail lines (ui#1164), so `host pve3 has flags noout` shows
   under the OSD_FLAGS warning.
*/

const STATUS = {
  health: {
    status: "HEALTH_WARN",
    checks: {
      OSD_FLAGS: {
        severity: "HEALTH_WARN",
        summary: { message: "1 OSDs or CRUSH {nodes, device-classes} have {NOUP,NODOWN,NOIN,NOOUT} flags set" },
        detail: [{ message: "host pve3 has flags noout" }],
      },
      MON_DISK_LOW: { severity: "HEALTH_WARN", message: "mons are low on available space" },
    },
  },
  osdmap: { osdmap: { num_osds: 3, num_up_osds: 3, num_in_osds: 2 } },
  fsmap: {},
}

beforeEach(() => {
  vi.clearAllMocks()
  pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
    if (path === "/nodes") return [{ node: "pve1" }]
    if (path.endsWith("/ceph/status")) return STATUS
    if (path.endsWith("/ceph/osd")) return { root: { children: [{ type: "osd", id: 0, status: "up", in: 1 }] } }
    if (path.endsWith("/ceph/mds")) return []
    throw new Error(`unexpected ${path}`)
  })
})

describe("GET /api/v1/connections/[id]/ceph/status", () => {
  it("normalises every health check with its summary and detail lines", async () => {
    const res = await callRoute(GET, { params: { id: "c1" } })
    expect(res.status).toBe(200)
    const json = await readJson<any>(res)
    expect(json.data._normalized.healthChecks).toEqual([
      {
        name: "OSD_FLAGS",
        severity: "HEALTH_WARN",
        summary: "1 OSDs or CRUSH {nodes, device-classes} have {NOUP,NODOWN,NOIN,NOOUT} flags set",
        detail: [{ message: "host pve3 has flags noout" }],
      },
      { name: "MON_DISK_LOW", severity: "HEALTH_WARN", summary: "mons are low on available space", detail: [] },
    ])
    expect(json.data._normalized.osd).toMatchObject({ num_osds: 3, num_up_osds: 3, num_in_osds: 2, list: [{ id: 0, up: true, in: true }] })
  })

  it("answers no data when the node has no Ceph", async () => {
    pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
      if (path === "/nodes") return [{ node: "pve1" }]
      throw new Error("500 not found")
    })
    const json = await readJson<any>(await callRoute(GET, { params: { id: "c1" } }))
    expect(json).toEqual({ data: null, message: "Ceph not configured" })
  })
})

describe("GET /api/v1/connections/[id]/ceph/status — a Ceph client node (ui#1617)", () => {
  it("reads the status and the OSDs on a node with ceph-mon, not on the client node listed first", async () => {
    pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
      if (path === "/nodes") return [{ node: "edge01", status: "online" }, { node: "pve1", status: "online" }]
      if (path === "/cluster/ceph/metadata?scope=versions") return { node: { pve1: {} } }
      if (path.startsWith("/nodes/edge01/")) throw new Error("PVE 500: binary not installed: /usr/bin/ceph-mon")
      if (path === "/nodes/pve1/ceph/status") return STATUS
      return []
    })
    const res = await callRoute(GET, { params: { id: "c1" } })
    expect(res.status).toBe(200)
    expect((await readJson<any>(res)).data.health.status).toBe("HEALTH_WARN")
    expect(pveFetch.mock.calls.map(([, p]) => p)).toEqual(expect.arrayContaining(["/nodes/pve1/ceph/status", "/nodes/pve1/ceph/osd", "/nodes/pve1/ceph/mds"]))
    expect(pveFetch.mock.calls.some(([, p]) => String(p).startsWith("/nodes/edge01/"))).toBe(false)
  })

  it("404 without any node, and Ceph not configured when every node refuses", async () => {
    pveFetch.mockImplementation(async (_conn: unknown, path: string) => (path === "/nodes" ? [] : null))
    expect((await callRoute(GET, { params: { id: "c1" } })).status).toBe(404)

    pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
      if (path === "/nodes") return [{ node: "edge01", status: "online" }]
      throw new Error("PVE 500: binary not installed: /usr/bin/ceph-mon")
    })
    expect(await readJson<any>(await callRoute(GET, { params: { id: "c1" } }))).toEqual({ data: null, message: "Ceph not configured" })
  })
})

