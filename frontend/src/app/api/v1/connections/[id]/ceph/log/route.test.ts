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

// The refusal of PVE on a node without ceph-mon, as measured on the lab (ui#1617).
const REFUSAL = (path: string) => new Error(`PVE 500 ${path}: {"message":"binary not installed: /usr/bin/ceph-mon\\n","data":null}`)

type Cluster = { nodes: { node: string; status: string }[]; withMon?: string[] | null; mons?: { name: string; host?: string }[]; clients?: string[]; monError?: Error }

/** A cluster as PVE answers it: `withMon` the nodes scope=versions lists (null: no such scope), `clients` the nodes that refuse Ceph reads. */
function cluster({ nodes, withMon = null, mons = [], clients = [], monError }: Cluster) {
  pveFetch.mockImplementation(async (_conn: unknown, path: string) => {
    if (path === "/nodes") return nodes
    if (path === "/cluster/ceph/metadata?scope=versions") {
      if (!withMon) throw new Error("PVE 400 /cluster/ceph/metadata: unknown parameter scope")
      return { node: Object.fromEntries(withMon.map(n => [n, { version: { str: "20.2.5" } }])) }
    }
    const node = /^\/nodes\/([^/]+)\/ceph\//.exec(path)?.[1]
    if (node && clients.includes(node)) throw REFUSAL(path)
    if (path.endsWith("/ceph/mon")) {
      if (monError) throw monError
      return mons
    }
    if (path.includes("/ceph/log?start=0&limit=1")) return { total: 1993, data: [LINE(1)] }
    if (path.includes("/ceph/log?start=1493&limit=500")) return { total: 1993, data: [LINE(1992), LINE(1993)] }
    throw new Error(`unexpected ${path}`)
  })
}

const PATHS = () => pveFetch.mock.calls.map(([, p]) => p as string)

beforeEach(() => {
  vi.clearAllMocks()
  cluster({
    nodes: [{ node: "pve3", status: "online" }, { node: "pve1", status: "online" }, { node: "pve2", status: "offline" }],
    withMon: ["pve1", "pve2", "pve3"],
    mons: [{ name: "pve3", host: "pve3" }, { name: "pve1", host: "pve1" }, { name: "pve2", host: "pve2" }],
  })
})

describe("GET /api/v1/connections/[id]/ceph/log", () => {
  it("reads the last lines of the first online node that carries a monitor, and lists those nodes", async () => {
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

  it("never reads a Ceph client node, first online by name: it lists the nodes that carry a monitor (ui#1617)", async () => {
    cluster({
      nodes: [{ node: "pve1", status: "online" }, { node: "edge01", status: "online" }, { node: "pve2", status: "online" }],
      withMon: ["pve1", "pve2"],
      mons: [{ name: "pve1", host: "pve1" }, { name: "pve2", host: "pve2" }],
      clients: ["edge01"],
    })
    const res = await callRoute(GET, { params: { id: "c1" } })
    expect(res.status).toBe(200)
    const json = await readJson<any>(res)
    expect(json.data.node).toBe("pve1")
    expect(json.data.nodes).toEqual(["pve1", "pve2"])
    expect(PATHS().some(p => p.startsWith("/nodes/edge01/"))).toBe(false)
    // Once per opening of the tab: /nodes and scope=versions, the monitor list, then the two reads of the log.
    expect(PATHS()).toHaveLength(5)
  })

  it("offers only the nodes that carry a monitor, a node with ceph-mon but no monitor left out, found by name or FQDN", async () => {
    cluster({
      nodes: [{ node: "osd1", status: "online" }, { node: "pve1", status: "online" }, { node: "pve2", status: "online" }],
      withMon: ["osd1", "pve1", "pve2"],
      mons: [{ name: "pve2" }, { name: "pve1", host: "pve1.lab.local" }],
    })
    const json = await readJson<any>(await callRoute(GET, { params: { id: "c1" } }))
    expect(json.data.node).toBe("pve1")
    expect(json.data.nodes).toEqual(["pve1", "pve2"])
    expect(PATHS()).toContain("/nodes/osd1/ceph/mon")
  })

  it("moves past a node that lost ceph-mon but is still listed, and offers it no more", async () => {
    cluster({
      nodes: [{ node: "pve1", status: "online" }, { node: "pve2", status: "online" }],
      withMon: ["pve1", "pve2"],
      mons: [{ name: "pve1", host: "pve1" }, { name: "pve2", host: "pve2" }],
      clients: ["pve1"],
    })
    const json = await readJson<any>(await callRoute(GET, { params: { id: "c1" } }))
    expect(json.data.node).toBe("pve2")
    expect(json.data.nodes).toEqual(["pve2"])
  })

  it("offers the online nodes with ceph-mon when the monitor list cannot be read or names no known node", async () => {
    cluster({
      nodes: [{ node: "pve1", status: "online" }, { node: "pve2", status: "online" }],
      withMon: ["pve1", "pve2"],
      monError: new Error("PVE 500 got timeout"),
    })
    let json = await readJson<any>(await callRoute(GET, { params: { id: "c1" } }))
    expect(json.data.nodes).toEqual(["pve1", "pve2"])

    cluster({ nodes: [{ node: "pve1", status: "online" }], withMon: ["pve1"], mons: [{ name: "mon-a", host: "elsewhere" }] })
    json = await readJson<any>(await callRoute(GET, { params: { id: "c1" } }))
    expect(json.data.nodes).toEqual(["pve1"])
  })

  it("asks the first online node, as before, on a PVE that lists no node with ceph-mon", async () => {
    cluster({ nodes: [{ node: "pve2", status: "online" }, { node: "pve1", status: "online" }], withMon: null, mons: [{ name: "pve1", host: "pve1" }, { name: "pve2", host: "pve2" }] })
    const json = await readJson<any>(await callRoute(GET, { params: { id: "c1" } }))
    expect(json.data.node).toBe("pve1")
    expect(json.data.nodes).toEqual(["pve1", "pve2"])
  })

  it("503 when no node is online, 500 with the PVE message when every node refuses", async () => {
    cluster({ nodes: [], withMon: ["pve1"] })
    expect((await callRoute(GET, { params: { id: "c1" } })).status).toBe(503)

    cluster({ nodes: [{ node: "edge01", status: "online" }], withMon: null, clients: ["edge01"] })
    const res = await callRoute(GET, { params: { id: "c1" } })
    expect(res.status).toBe(500)
    expect((await readJson<any>(res)).error).toContain("binary not installed")
  })

  it("refuses a node name that cannot be one, before any PVE call", async () => {
    for (const node of ["../cluster", "pve 1", ""]) {
      const res = await callRoute(GET, { params: { id: "c1" }, searchParams: { node } })
      expect(res.status).toBe(400)
    }
    expect(pveFetch).not.toHaveBeenCalled()
  })
})
