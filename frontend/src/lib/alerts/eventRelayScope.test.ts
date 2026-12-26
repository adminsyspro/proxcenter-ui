import { beforeEach, describe, expect, it, vi } from "vitest"

// roadmap#224: the alert events the browser relays are kept only when the
// caller could have read them on GET /api/v1/events.
const h = vi.hoisted(() => ({
  tenantId: "default",
  infra: { kind: "provider" } as any,
  tenantConnections: new Set<string>(["prod", "dr"]),
  vdcVmids: new Map<string, Set<string>>(),
  rbac: null as any,
  getVdcVmids: vi.fn(),
  rbacScope: vi.fn(),
  pveFetch: vi.fn(),
  /** What Proxmox answers, per connection. */
  pve: {} as Record<string, { tasks?: any[] | Error; log?: any[]; guests?: any[]; nodes?: Record<string, any[]> }>,
}))

vi.mock("@/lib/tenant", () => ({
  DEFAULT_TENANT_ID: "default",
  getCurrentTenantId: async () => h.tenantId,
  getTenantConnectionIds: async () => h.tenantConnections,
}))
vi.mock("@/lib/tenant/infraScope", async (orig) => ({
  ...(await orig<typeof import("@/lib/tenant/infraScope")>()),
  getTenantInfrastructureScope: async () => h.infra,
}))
vi.mock("./vdcVmids", () => ({ getVdcVmidsByConnection: (...a: unknown[]) => h.getVdcVmids(...a) }))
vi.mock("@/lib/rbac", () => ({
  PERMISSIONS: { CONNECTION_VIEW: "connection.view" },
  getCurrentRbacInfraScope: (...a: unknown[]) => h.rbacScope(...a),
}))

vi.mock("@/lib/db/prisma", () => ({ prisma: { connection: { findMany: async ({ where }: any) =>
  where.id.in.map((id: string) => ({ id, name: `PVE-${id}`, tenantId: "owner" })) } } }))
vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: async (id: string, tenantId: string) => {
  if (tenantId !== "owner") throw new Error("Connection not found")
  return { id }
} }))
vi.mock("@/lib/proxmox/client", () => ({ pveFetch: (...a: unknown[]) => h.pveFetch(...a) }))

import { isRelayedEventVisible, resolveRelayScope, scopeRelayedEvents, type RelayScope } from "./eventRelayScope"

const upid = (node: string, vmid = "") => `UPID:${node}:0001:0002:0003:qmstart:${vmid}:root@pam:`
/** An event as the feed serves it: what the browser relays. */
const task = (connectionId: string | undefined, node: string, vmid?: string) => ({
  ...(connectionId === undefined ? {} : { connectionId, connectionName: `PVE-${connectionId}` }),
  id: upid(node, vmid), ts: "2026-11-12T07:00:00.000Z",
  category: "task", level: "info", type: "qmstart", typeLabel: "qmstart", node, entity: vmid ?? node,
  user: "root@pam", status: "OK", message: `qmstart${vmid ? ` (${vmid})` : ""} - OK`,
})
const log = (connectionId: string, node: string) => ({
  connectionId, connectionName: `PVE-${connectionId}`, id: `${connectionId}-log-1`, ts: "2026-11-12T07:00:00.000Z",
  category: "log", level: "error", type: "pvedaemon", typeLabel: "pvedaemon", node, entity: node, user: "system", message: "link down",
})
const START = Date.parse("2026-11-12T07:00:00.000Z") / 1000
/** The same ones as Proxmox lists them. */
const pveTask = (node: string, vmid?: string, over = {}) => ({ upid: upid(node, vmid), node, id: vmid ?? "", type: "qmstart", user: "root@pam", starttime: START, endtime: START + 1, status: "OK", ...over })
const pveLog = (node: string, over = {}) => ({ uid: 1, time: START, node, pri: 3, tag: "pvedaemon", msg: "link down", ...over })

const vdc = {
  kind: "iaas",
  vdcScope: { connectionIds: new Set(["prod"]), nodesByConnection: new Map([["prod", new Set(["pve1", "pve2", "pve3"])]]) },
}

beforeEach(() => {
  h.tenantId = "default"
  h.infra = { kind: "provider" }
  h.tenantConnections = new Set(["prod", "dr"])
  h.rbac = null
  h.getVdcVmids.mockReset().mockImplementation(async () => new Map([["prod", new Set(["106", "110"])]]))
  h.rbacScope.mockReset().mockImplementation(async () => h.rbac)
  h.pve = {
    prod: { tasks: [pveTask("pve1"), pveTask("pve2"), pveTask("pve1", "100"), pveTask("pve3", "106"), pveTask("pve3", "116"), pveTask("pve3", "7201")], log: [pveLog("pve1"), pveLog("pve2")] },
    dr: { tasks: [pveTask("pve1-dr"), pveTask("pve1-dr", "106")] },
    own: { tasks: [pveTask("pve1", "100")], log: [pveLog("pve1")] },
  }
  h.pveFetch.mockReset().mockImplementation(async (conn: { id: string }, path: string) => {
    const pve = h.pve[conn.id]
    if (path === "/cluster/tasks") {
      if (pve.tasks instanceof Error) throw pve.tasks
      return pve.tasks ?? []
    }
    if (path.startsWith("/cluster/log")) return pve.log ?? []
    if (path === "/cluster/resources?type=vm") return pve.guests ?? []
    if (path === "/nodes") return Object.keys(pve.nodes ?? {}).map(node => ({ node }))
    return pve.nodes?.[path.split("/")[2]] ?? []
  })
})

describe("scopeRelayedEvents", () => {
  it("passes everything the provider's unrestricted feed holds", async () => {
    const events = [task("prod", "pve3", "7201"), log("prod", "pve1"), task("dr", "pve1-dr")]
    expect(await scopeRelayedEvents(events)).toEqual(events)
    expect(h.rbacScope).toHaveBeenCalledWith("connection.view")
    expect(h.getVdcVmids).not.toHaveBeenCalled()
  })

  it("keeps a vDC tenant's own guests and drops a neighbour's guest, a node task, a log and a connection-less event", async () => {
    h.tenantId = "tenant-vdc"
    h.infra = vdc
    const own = task("prod", "pve3", "106")
    const kept = await scopeRelayedEvents([own, task("prod", "pve3", "7201"), task("prod", "pve2"), log("prod", "pve1"), task(undefined, "pve2", "106"), task("dr", "pve1-dr", "106")])
    expect(kept).toEqual([own])
    expect(h.getVdcVmids).toHaveBeenCalledWith("tenant-vdc")
  })

  it("keeps an MSP's own connections only, and never a connection-less event", async () => {
    h.tenantId = "tenant-msp"
    h.infra = { kind: "msp", connectionIds: new Set(["own"]) }
    h.tenantConnections = new Set(["own"])
    const mine = [task("own", "pve1", "100"), log("own", "pve1")]
    expect(await scopeRelayedEvents([...mine, task("prod", "pve1", "100"), task(undefined, "pve1")])).toEqual(mine)
  })

  it("narrows to the caller's node and guest grants", async () => {
    h.rbac = {
      fullConnections: new Set<string>(),
      nodesByConnection: new Map([["prod", new Set(["pve1"])]]),
      nodeGrantsByConnection: new Map([["prod", new Set(["pve1"])]]),
      guestGrantsByConnection: new Map([["prod", new Set(["7201"])]]),
      guestDerived: false,
    }
    const kept = await scopeRelayedEvents([task("prod", "pve1"), task("prod", "pve3", "7201"), task("prod", "pve3", "116"), log("prod", "pve1"), log("prod", "pve2"), task("dr", "pve1-dr"), task(undefined, "pve1")])
    expect(kept).toEqual([task("prod", "pve1"), task("prod", "pve3", "7201"), log("prod", "pve1")])
  })

  it("forwards only the checked keys: a second spelling of a field never reaches the orchestrator", async () => {
    h.tenantId = "tenant-vdc"
    h.infra = vdc
    const forged = { ...task("prod", "pve3", "106"), CONNECTIONID: "dr", Node: "pve1-dr", ENTITY: "999", connectionid: "dr", initiatedBy: { email: "x" }, durationSec: 3, entityName: null }
    const [kept] = await scopeRelayedEvents([forged])
    expect(kept).toEqual(task("prod", "pve3", "106"))
    expect(Object.keys(kept).every(k => k === k.replace(/[A-Z]{2,}/, ""))).toBe(true)
    expect(JSON.stringify(kept)).not.toMatch(/"dr"|pve1-dr|999/)
  })

  it("takes an MSP's connections from its own clusters, not from vDC rows it may still carry", async () => {
    h.tenantId = "tenant-msp"
    h.infra = { kind: "msp", connectionIds: new Set(["own"]) }
    h.tenantConnections = new Set(["own", "prod"])
    const mine = task("own", "pve1", "100")
    expect(await scopeRelayedEvents([mine, task("prod", "pve1", "100")])).toEqual([mine])
  })

  it("drops a task and a log line Proxmox does not list", async () => {
    const invented = { ...task("prod", "pve3", "106"), id: upid("pve3", "106").replace("0001", "BEEF") }
    expect(await scopeRelayedEvents([invented, { ...log("prod", "pve1"), id: "prod-log-999" }, log("prod", "pve3")])).toEqual([])
  })

  it("relays what Proxmox says of the event, not the text of the body", async () => {
    h.pve.prod.guests = [{ vmid: 106, name: "Debian-vDC" }]
    const words = { ts: "2030-01-01T00:00:00.000Z", level: "error", type: "vzdump", typeLabel: "x", entityName: "x", user: "ceo", status: "x", message: "call this number", details: "x", connectionName: "x" }
    const kept = await scopeRelayedEvents([{ ...task("prod", "pve3", "106"), ...words }, { ...log("prod", "pve1"), ...words }])
    expect(kept).toEqual([{ ...task("prod", "pve3", "106"), entityName: "Debian-vDC", message: "qmstart (Debian-vDC) - OK" }, log("prod", "pve1")])
  })

  it("relays an event once, however many times the body repeats it", async () => {
    expect(await scopeRelayedEvents(Array.from({ length: 50 }, () => task("prod", "pve3", "106")))).toHaveLength(1)
    expect(h.pveFetch.mock.calls.filter(([, path]) => path === "/cluster/tasks")).toHaveLength(1)
  })

  it("names no host in what a vDC tenant's event says", async () => {
    h.tenantId = "tenant-vdc"
    h.infra = vdc
    h.pve.prod.tasks = [pveTask("pve3", "106", { status: "can't reach pve2" })]
    const [kept] = await scopeRelayedEvents([task("prod", "pve3", "106")])
    expect(kept.message).not.toContain("pve2")
    expect(kept.status).not.toContain("pve2")
    expect(kept).toMatchObject({ level: "error", node: "pve3" })
  })

  it("reads the tasks node by node on a standalone host", async () => {
    h.pve.dr = { tasks: new Error("no cluster"), nodes: { "pve1-dr": [pveTask("pve1-dr")] } }
    expect(await scopeRelayedEvents([task("dr", "pve1-dr")])).toEqual([task("dr", "pve1-dr")])
  })

  it("asks only the connections named, and one that does not answer holds back its own events only", async () => {
    h.pve.dr = { tasks: new Error("offline") }
    expect(await scopeRelayedEvents([task("dr", "pve1-dr"), task("prod", "pve1")])).toEqual([task("prod", "pve1")])
    h.pveFetch.mockClear()
    await scopeRelayedEvents([task("prod", "pve1")])
    expect(new Set(h.pveFetch.mock.calls.map(([conn]) => conn.id))).toEqual(new Set(["prod"]))
    expect(h.pveFetch.mock.calls.some(([, path]) => path.startsWith("/cluster/log"))).toBe(false)
  })

  it("does not resolve anything for an empty batch", async () => {
    expect(await scopeRelayedEvents([])).toEqual([])
    expect(h.rbacScope).not.toHaveBeenCalled()
  })
})

describe("isRelayedEventVisible", () => {
  const provider: RelayScope = { connectionIds: new Set(["prod"]), vdcScope: null, vdcVmids: null, rbacScope: null, hostNames: null }

  it("drops what the feed never produces: non-objects, other categories, a non-string connection", () => {
    for (const e of [null, "x", 42, [task("prod", "pve1")], { ...task("prod", "pve1"), category: "alert" }, { ...task("prod", "pve1"), connectionId: 7 }, { ...task("prod", "pve1"), connectionId: "" }]) {
      expect(isRelayedEventVisible(e, provider), JSON.stringify(e)).toBe(false)
    }
  })

  it("ties the event id to what was checked: the orchestrator remembers ids across tenants", () => {
    // A task id is its UPID, which names the node; a log id names its connection.
    expect(isRelayedEventVisible({ ...task("prod", "pve1"), id: "UPID:pve2:0001:0002:0003:qmstart::root@pam:" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...task("prod", "pve1"), id: "evt-1" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...task("prod", "pve1"), id: undefined }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...log("prod", "pve1"), id: "dr-log-1" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...log("prod", "pve1"), id: "UPID:pve1:0001:0002:0003:qmstart::root@pam:" }, provider)).toBe(false)
    expect(isRelayedEventVisible(task("prod", "pve1"), provider)).toBe(true)
    expect(isRelayedEventVisible(log("prod", "pve1"), provider)).toBe(true)
  })

  it("takes only the id shapes the feed produces, bound to the checked node and guest", () => {
    // Alert visibility reads the guest from the UPID's 7th field: it must be the entity that was checked.
    expect(isRelayedEventVisible({ ...task("prod", "pve1", "106"), id: "UPID:pve1:0001:0002:0003:qmstart:7201:root@pam:" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...task("prod", "pve1"), id: "UPID:pve1:0001:0002:0003:aptupdate:7201:root@pam:" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...task("prod", "pve1", "106"), id: "UPID:pve1:0001:0002:0003:qmstart:106:root@pam:@prod/pve2" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...task("prod", "pve1", "106"), id: "UPID:pve1:0001:0002:0003:qmstart:106:root@pam:x:" }, provider)).toBe(false)
    // A log id is "<connection>-log-<uid>", and a log line is about its node.
    expect(isRelayedEventVisible({ ...log("prod", "pve1"), id: "prod-log-500@prod/pve2" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...log("prod", "pve1"), id: "prod-log-" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...log("prod", "pve1"), entity: "pve2" }, provider)).toBe(false)
    expect(isRelayedEventVisible({ ...log("prod", "pve1"), entity: undefined }, provider)).toBe(true)
  })

  it("drops a task without a node, which the feed never produces", () => {
    const { node: _n, ...noNode } = task("prod", "pve1", "106")
    expect(isRelayedEventVisible(noNode, provider)).toBe(false)
  })

  it("drops a connection outside the tenant's", () => {
    expect(isRelayedEventVisible(task("other", "pve1"), provider)).toBe(false)
  })

  it("fails closed on a vDC connection whose nodes or pool did not resolve", () => {
    const s: RelayScope = { connectionIds: new Set(["prod"]), vdcScope: { connectionIds: new Set(["prod"]), nodesByConnection: new Map() } as any, vdcVmids: new Map(), rbacScope: null, hostNames: null }
    expect(isRelayedEventVisible(task("prod", "pve1", "106"), s)).toBe(false)
  })

  it("drops an event without a connection: there is nowhere to read it back", () => {
    expect(isRelayedEventVisible(task(undefined, "pve1"), provider)).toBe(false)
  })
})

describe("resolveRelayScope", () => {
  it("takes a vDC tenant's connections from its vDCs, not from the tenant's own rows", async () => {
    h.tenantId = "tenant-vdc"
    h.infra = vdc
    h.tenantConnections = new Set(["prod", "pbs"])
    const s = await resolveRelayScope()
    expect([...s.connectionIds]).toEqual(["prod"])
    expect(s.vdcScope).toBe(vdc.vdcScope)
    expect(s.vdcVmids?.get("prod")).toEqual(new Set(["106", "110"]))
  })
})
