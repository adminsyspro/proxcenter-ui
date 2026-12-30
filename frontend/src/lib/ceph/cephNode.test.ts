import { beforeEach, describe, expect, it, vi } from "vitest"

const pveFetch = vi.fn()
vi.mock("@/lib/proxmox/client", () => ({
  pveFetch: (...args: unknown[]) => pveFetch(...args),
}))

import {
  cephNodeOrder,
  cephNodeOrderOf,
  detectCeph,
  isNoCephMonError,
  monitorNodes,
  onCephNode,
  onlineNodes,
  pickCephNode,
  readCephMonNodes,
  readCephNodeOrder,
  versionNodes,
} from "./cephNode"

/*
   ui#1617: a node that only consumes Ceph answers every /nodes/{n}/ceph/*
   read with "binary not installed: /usr/bin/ceph-mon". The refusals and the
   scope=versions answer below are the ones measured on the lab (PVE 9.3,
   Ceph 20.2), the flag /run/pve-ceph-install-flag set on pve1-dr.
*/

const conn = { baseUrl: "https://h", apiToken: "t" }
const REFUSAL = new Error('PVE 500 /nodes/edge01/ceph/log?start=0&limit=1: {"message":"binary not installed: /usr/bin/ceph-mon\\n","data":null}')
const NOT_INITIALIZED = new Error("PVE 500 /nodes/pve4/ceph/status: pveceph configuration not initialized - missing '/etc/pve/ceph.conf'")
const VERSIONS = { node: { pve1: { version: { str: "20.2.5" } }, pve2: { version: { str: "20.2.5" } }, pve9: { version: { str: "20.2.5" } } } }
const NODES = [
  { node: "pve2", status: "online" },
  { node: "edge01", status: "online" },
  { node: "pve1", status: "online" },
  { node: "pve9", status: "offline" },
]

beforeEach(() => vi.clearAllMocks())

describe("isNoCephMonError", () => {
  it("knows the refusal of a node without ceph-mon, and of a node where Ceph is not set up", () => {
    expect(isNoCephMonError(REFUSAL)).toBe(true)
    expect(isNoCephMonError(NOT_INITIALIZED)).toBe(true)
    expect(isNoCephMonError("binary not installed: /usr/bin/ceph-mon")).toBe(true)
  })

  it("leaves any other error alone", () => {
    expect(isNoCephMonError(new Error("PVE 500 /nodes/pve1/ceph/status: got timeout"))).toBe(false)
    expect(isNoCephMonError(new Error("binary not installed: /usr/bin/ceph-osd"))).toBe(false)
    expect(isNoCephMonError(null)).toBe(false)
    expect(isNoCephMonError(undefined)).toBe(false)
  })
})

describe("onlineNodes and versionNodes", () => {
  it("keeps the online nodes, sorted by name, numbers in order", () => {
    expect(onlineNodes([{ node: "pve10", status: "online" }, { node: "pve2", status: "online" }, { node: "x", status: "offline" }, { status: "online" }])).toEqual(["pve2", "pve10"])
    expect(onlineNodes(null)).toEqual([])
  })

  it("reads the node names of scope=versions, null when the answer carries none", () => {
    expect(versionNodes(VERSIONS)).toEqual(new Set(["pve1", "pve2", "pve9"]))
    expect(versionNodes({ node: {} })).toEqual(new Set())
    expect(versionNodes({})).toBeNull()
    expect(versionNodes({ node: ["pve1"] })).toBeNull()
    expect(versionNodes(null)).toBeNull()
  })
})

describe("cephNodeOrder", () => {
  it("puts the online nodes that have ceph-mon in name order, never a client node", () => {
    expect(cephNodeOrder(NODES, VERSIONS)).toEqual(["pve1", "pve2"])
  })

  it("falls back to one node, the first online, when PVE gives no list: a cluster without Ceph is asked once", () => {
    expect(cephNodeOrder(NODES, null)).toEqual(["edge01"])
    expect(cephNodeOrder(NODES, { node: {} })).toEqual(["edge01"])
  })

  it("falls back to the first online node when none of the nodes with ceph-mon is online", () => {
    expect(cephNodeOrder(NODES, { node: { pve9: {} } })).toEqual(["edge01"])
  })

  it("takes the first listed node when none is online, and nothing without nodes", () => {
    expect(cephNodeOrder([{ node: "pve3", status: "offline" }], VERSIONS)).toEqual(["pve3"])
    expect(cephNodeOrder([], VERSIONS)).toEqual([])
    expect(cephNodeOrder(undefined, VERSIONS)).toEqual([])
  })
})

describe("readCephNodeOrder", () => {
  it("reads /nodes and scope=versions, and orders the nodes", async () => {
    pveFetch.mockImplementation(async (_c: unknown, path: string) => (path === "/nodes" ? NODES : VERSIONS))
    const read = await readCephNodeOrder(conn)
    expect(read.order).toEqual(["pve1", "pve2"])
    expect(read.nodes).toEqual(NODES)
    expect(pveFetch.mock.calls.map(([, p]) => p).sort()).toEqual(["/cluster/ceph/metadata?scope=versions", "/nodes"])
  })

  it("keeps the order of before when scope=versions fails, and copes with a /nodes that is no list", async () => {
    pveFetch.mockImplementation(async (_c: unknown, path: string) => {
      if (path === "/nodes") return NODES
      throw new Error("PVE 403 permission check failed")
    })
    expect((await readCephNodeOrder(conn)).order).toEqual(["edge01"])

    pveFetch.mockImplementation(async (_c: unknown, path: string) => (path === "/nodes" ? null : VERSIONS))
    expect(await readCephNodeOrder(conn)).toEqual({ nodes: [], order: [] })
  })
})

describe("onCephNode", () => {
  it("reads on the first node when it answers", async () => {
    const read = vi.fn(async (node: string) => `log of ${node}`)
    expect(await onCephNode(["pve1", "pve2"], read)).toEqual({ node: "pve1", value: "log of pve1", skipped: [] })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("moves to the next node only when PVE refused for want of ceph-mon", async () => {
    const read = vi.fn(async (node: string) => {
      if (node === "pve1") throw REFUSAL
      return `log of ${node}`
    })
    expect(await onCephNode(["pve1", "pve2", "pve3"], read)).toEqual({ node: "pve2", value: "log of pve2", skipped: ["pve1"] })
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("stops on any other error, without asking the other nodes", async () => {
    const read = vi.fn(async () => { throw new Error("got timeout") })
    await expect(onCephNode(["pve1", "pve2"], read)).rejects.toThrow("got timeout")
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("throws the last refusal when every node refused, and says so when there is no node", async () => {
    await expect(onCephNode(["pve1", "pve2"], async () => { throw REFUSAL })).rejects.toBe(REFUSAL)
    await expect(onCephNode([], async () => "never")).rejects.toThrow("No online node")
  })
})

describe("readCephMonNodes and pickCephNode", () => {
  const CLUSTER_STATUS = [
    { type: "cluster", name: "lab" },
    { type: "node", name: "edge01", online: 1 },
    { type: "node", name: "pve1", online: 1 },
    { type: "node", name: "pve2", online: 0 },
  ]

  it("reads the nodes with ceph-mon, null when PVE gives no list", async () => {
    pveFetch.mockResolvedValueOnce(VERSIONS)
    expect(await readCephMonNodes(conn)).toEqual(new Set(["pve1", "pve2", "pve9"]))
    pveFetch.mockRejectedValueOnce(new Error("PVE 501"))
    expect(await readCephMonNodes(conn)).toBeNull()
  })

  it("keeps the preferred node while it is online, without any other read", async () => {
    expect(await pickCephNode(conn, CLUSTER_STATUS, "pve1")).toBe("pve1")
    expect(pveFetch).not.toHaveBeenCalled()
  })

  it("takes an online node with ceph-mon, not the first online one, when no node or an offline one is preferred", async () => {
    pveFetch.mockResolvedValue(VERSIONS)
    expect(await pickCephNode(conn, CLUSTER_STATUS)).toBe("pve1")
    expect(await pickCephNode(conn, CLUSTER_STATUS, "pve2")).toBe("pve1")
    expect(pveFetch).toHaveBeenCalledWith(conn, "/cluster/ceph/metadata?scope=versions")
  })

  it("falls back to the first online node when PVE gives no list, and to null when no node is online", async () => {
    pveFetch.mockRejectedValue(new Error("PVE 501"))
    expect(await pickCephNode(conn, CLUSTER_STATUS)).toBe("edge01")
    expect(await pickCephNode(conn, [{ type: "node", name: "pve1", online: 0 }], "pve1")).toBeNull()
  })
})

describe("monitorNodes", () => {
  it("names the online nodes of the monmap, matched short name against FQDN", () => {
    const status = { monmap: { mons: [{ name: "pve2" }, { name: "pve1.lab.local" }, { name: "pve9" }, { name: 7 }] } }
    expect(monitorNodes(status, NODES)).toEqual(["pve1", "pve2"])
  })

  it("names nothing without a monmap", () => {
    expect(monitorNodes(null, NODES)).toEqual([])
    expect(monitorNodes({ monmap: {} }, NODES)).toEqual([])
  })
})

describe("detectCeph", () => {
  it("asks a node with ceph-mon, never the client node listed first", async () => {
    pveFetch.mockImplementation(async (_c: unknown, path: string) => {
      if (path === "/nodes") return NODES
      if (path.startsWith("/cluster/ceph/metadata")) return VERSIONS
      if (path === "/nodes/pve1/ceph/status") return { health: { status: "HEALTH_OK" } }
      throw new Error(`unexpected ${path}`)
    })
    expect(await detectCeph(conn)).toEqual({ hasCeph: true, node: "pve1" })
  })

  it("moves past a node PVE refuses, and answers no Ceph when no node can tell", async () => {
    pveFetch.mockImplementation(async (_c: unknown, path: string) => {
      if (path === "/nodes") return NODES
      if (path.startsWith("/cluster/ceph/metadata")) return VERSIONS
      if (path === "/nodes/pve1/ceph/status") throw REFUSAL
      if (path === "/nodes/pve2/ceph/status") return { health: { status: "HEALTH_WARN" } }
      throw new Error(`unexpected ${path}`)
    })
    expect(await detectCeph(conn)).toEqual({ hasCeph: true, node: "pve2" })

    pveFetch.mockImplementation(async (_c: unknown, path: string) => {
      if (path === "/nodes") return NODES
      if (path.startsWith("/cluster/ceph/metadata")) return { node: {} }
      throw REFUSAL
    })
    expect(await detectCeph(conn)).toEqual({ hasCeph: false, node: "edge01", error: REFUSAL.message })
  })

  it("answers null when the nodes cannot be listed, and no node when there is none", async () => {
    pveFetch.mockRejectedValue(new Error("fetch failed"))
    expect(await detectCeph(conn)).toBeNull()

    pveFetch.mockImplementation(async (_c: unknown, path: string) => (path === "/nodes" ? [] : VERSIONS))
    expect(await detectCeph(conn)).toEqual({ hasCeph: false, node: null })
  })
})

describe("cephNodeOrderOf", () => {
  const CLUSTER_STATUS = [
    { type: "cluster", name: "lab" },
    { type: "node", name: "edge01", online: 1 },
    { type: "node", name: "pve2", online: true },
    { type: "node", name: "pve1", online: 1 },
    { type: "node", name: "pve9", online: 0 },
  ]

  it("orders the online nodes of /cluster/status that have ceph-mon", async () => {
    pveFetch.mockResolvedValue(VERSIONS)
    expect(await cephNodeOrderOf(conn, CLUSTER_STATUS)).toEqual(["pve1", "pve2"])
  })

  it("takes the first online node without the list, and none, without reading it, when no node is online", async () => {
    pveFetch.mockRejectedValue(new Error("PVE 501"))
    expect(await cephNodeOrderOf(conn, CLUSTER_STATUS)).toEqual(["edge01"])
    pveFetch.mockClear()
    expect(await cephNodeOrderOf(conn, [{ type: "node", name: "pve1", online: 0 }])).toEqual([])
    expect(await cephNodeOrderOf(conn, null)).toEqual([])
    expect(pveFetch).not.toHaveBeenCalled()
  })
})

