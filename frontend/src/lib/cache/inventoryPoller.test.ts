import { beforeEach, describe, expect, it, vi } from "vitest"

import { holdGuestNics, resetNicHolds } from "@/lib/vdc/nicHold"

import type { InventoryEvent } from "./inventoryPoller"

/**
 * The poller must carry the raw PVE `tags` string on every vm:* event, exactly
 * where `pool` is already carried, so the SSE delta gate can match tag grants
 * without a DB round-trip per event (issue #633).
 */

const { findManyMock, pveFetchMock } = vi.hoisted(() => ({
  findManyMock: vi.fn(),
  pveFetchMock: vi.fn(),
}))

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    connection: {
      findMany: (...a: any[]) => findManyMock(...a),
      findUnique: vi.fn().mockResolvedValue({ tenantId: "t1" }),
    },
  },
}))

vi.mock("@/lib/connections/getConnection", () => ({
  getConnectionById: vi.fn().mockResolvedValue({ baseUrl: "https://pve.local", apiToken: "tok" }),
}))

vi.mock("@/lib/proxmox/client", () => ({
  pveFetch: (...a: any[]) => pveFetchMock(...a),
}))

// Auto-HA disabled: getSetting returns nothing for auto_ha:<connId>
vi.mock("@/lib/db/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
}))

vi.mock("@/lib/proxmox/discoverNodeIps", () => ({
  discoverNodeIps: vi.fn().mockResolvedValue(undefined),
}))

// Healthy connection: no periodic IP re-discovery
vi.mock("@/lib/cache/nodeIpCache", () => ({
  getFailureCount: () => 0,
  getNodeIps: () => ["10.0.0.1"],
}))

type Poller = typeof import("./inventoryPoller")

let poller: Poller

/** Let the un-awaited pollAll() chain settle. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

/**
 * Bootstrap the poller with `first`, then poll again with `second`, returning
 * the events emitted by that second cycle only (the bootstrap poll emits none).
 */
async function pollTwice(first: any[], second: any[]): Promise<InventoryEvent[]> {
  const received: InventoryEvent[] = []
  pveFetchMock.mockResolvedValue(first)
  const unsubscribe = poller.subscribe(events => received.push(...events))
  await settle()
  expect(received).toEqual([])

  pveFetchMock.mockResolvedValue(second)
  poller.triggerPoll()
  await settle()
  unsubscribe()
  return received
}

beforeEach(async () => {
  vi.clearAllMocks()
  // Fresh module state: prevState / firstPollComplete are module-level.
  vi.resetModules()
  findManyMock.mockResolvedValue([{ id: "connA", name: "A", tenantId: "t1" }])
  poller = await import("./inventoryPoller")
})

describe("inventoryPoller tag threading", () => {
  it("carries tags on vm:added for a newly seen guest", async () => {
    const events = await pollTwice(
      [],
      [{ type: "qemu", vmid: 100, node: "n1", status: "running", pool: "poolA", tags: "prod;web" }],
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ event: "vm:added", vmid: 100, pool: "poolA", tags: "prod;web" })
  })

  it("carries tags on vm:update", async () => {
    const events = await pollTwice(
      [{ type: "qemu", vmid: 100, node: "n1", status: "stopped", pool: "poolA", tags: "prod" }],
      [{ type: "qemu", vmid: 100, node: "n1", status: "running", pool: "poolA", tags: "prod" }],
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ event: "vm:update", vmid: 100, pool: "poolA", tags: "prod" })
  })

  it("carries the last known tags on vm:removed when a guest disappears", async () => {
    const events = await pollTwice(
      [{ type: "qemu", vmid: 100, node: "n1", status: "running", pool: "poolA", tags: "prod" }],
      [],
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ event: "vm:removed", vmid: 100, pool: "poolA", tags: "prod" })
  })

  it("carries tags on both halves of a relocation", async () => {
    const events = await pollTwice(
      [{ type: "qemu", vmid: 100, node: "n1", status: "running", pool: "poolA", tags: "prod" }],
      [{ type: "qemu", vmid: 100, node: "n2", status: "running", pool: "poolB", tags: "prod,web" }],
    )

    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ event: "vm:removed", node: "n1", pool: "poolA", tags: "prod" })
    expect(events[1]).toMatchObject({ event: "vm:added", node: "n2", pool: "poolB", tags: "prod,web" })
  })

  it("leaves node:update untouched (no tags on hosts)", async () => {
    const events = await pollTwice(
      [{ type: "node", node: "n1", status: "online", cpu: 0.1 }],
      [{ type: "node", node: "n1", status: "offline", cpu: 0.1 }],
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ event: "node:update", node: "n1", status: "offline" })
    expect(events[0]).not.toHaveProperty("tags")
  })
})

/**
 * The guest lock rides on vm:update, so the tree shows a backup or snapshot
 * lock and clears it without reading the whole inventory again (#125).
 * Proxmox omits `lock` when there is none: the release goes out as null.
 */
describe("inventoryPoller guest lock", () => {
  const vm = (over: object = {}) => ({ type: "qemu", vmid: 100, node: "n1", status: "running", ...over })

  it("sends the lock a guest takes", async () => {
    const events = await pollTwice([vm()], [vm({ lock: "backup" })])

    expect(events).toEqual([expect.objectContaining({ event: "vm:update", vmid: 100, lock: "backup" })])
  })

  it("sends null when the lock is released", async () => {
    const events = await pollTwice([vm({ lock: "snapshot" })], [vm()])

    expect(events).toEqual([expect.objectContaining({ event: "vm:update", vmid: 100, lock: null })])
  })

  it("sends nothing while the lock stays the same", async () => {
    expect(await pollTwice([vm({ lock: "backup" })], [vm({ lock: "backup" })])).toEqual([])
  })
})

/**
 * A DR replica lands on its target cluster as a brand new guest, so Auto-HA
 * handed it to the CRM with state "started". That overrides the onboot: 0 the
 * replica config carries on purpose and undoes every `qm stop` a test failover
 * cleanup issues, leaving a second writer on an image the next incremental
 * sync imports into. The orchestrator tags replicas; Auto-HA must skip them.
 */
describe("inventoryPoller Auto-HA", () => {
  async function haCallsFor(guest: any) {
    const { getSetting } = await import("@/lib/db/settings")

    ;(getSetting as any).mockResolvedValue({ enabled: true, state: "started" })
    await pollTwice([], [guest])

    return pveFetchMock.mock.calls.filter(call => call[1] === "/cluster/ha/resources")
  }

  it("enables HA on a guest somebody really did add", async () => {
    const calls = await haCallsFor({ type: "qemu", vmid: 100, node: "n1", status: "running", tags: "prod" })

    expect(calls).toHaveLength(1)
    expect(calls[0][2].body).toContain("sid=vm%3A100")
  })

  it("never enables HA on a DR replica", async () => {
    const calls = await haCallsFor({ type: "qemu", vmid: 9100, node: "n1", status: "stopped", tags: "prod;proxcenter-replica" })

    expect(calls).toEqual([])
  })

  it("waits for the NICs of a tenant's clone to be limited before HA starts it", async () => {
    resetNicHolds()
    const guest = { type: "qemu", vmid: 102, node: "n1", status: "stopped" }
    const done = holdGuestNics("connA", 102)
    expect(await haCallsFor(guest)).toEqual([])

    done()
    await settle()
    expect(pveFetchMock.mock.calls.filter(call => call[1] === "/cluster/ha/resources")).toHaveLength(1)
  })

  it("does not start a guest whose NICs could not be limited", async () => {
    resetNicHolds()
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    holdGuestNics("connA", 103)("locked")
    expect(await haCallsFor({ type: "qemu", vmid: 103, node: "n1", status: "stopped" })).toEqual([])
    await settle()
    expect(pveFetchMock.mock.calls.filter(call => call[1] === "/cluster/ha/resources")).toEqual([])
    expect(error).toHaveBeenCalledWith("[auto-ha] Failed to enable HA on vm:103:", expect.stringContaining("not limited"))
    error.mockRestore()
  })

  it("matches the tag exactly, not as a substring", async () => {
    const calls = await haCallsFor({ type: "qemu", vmid: 101, node: "n1", status: "running", tags: "proxcenter-replicated" })

    expect(calls).toHaveLength(1)
  })
})

/**
 * POST /api/v1/inventory/poll after every VM action and the 15 s tick used to
 * start cycles on top of each other (#126): one more /cluster/resources read
 * per trigger, and a cycle that read Proxmox first could finish last and send
 * the older state.
 */
describe("inventoryPoller cycles", () => {
  const vm = (status: string) => ({ type: "qemu", vmid: 100, node: "n1", status })
  const resourceReads = () => pveFetchMock.mock.calls.filter(call => call[1] === "/cluster/resources").length

  /** The next /cluster/resources read hangs until the returned function resolves it. */
  function holdNextRead(): (value: any[]) => void {
    let release!: (value: any[]) => void
    pveFetchMock.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    return value => release(value)
  }

  async function bootstrap(received: InventoryEvent[]) {
    pveFetchMock.mockResolvedValue([vm("stopped")])
    const unsubscribe = poller.subscribe(events => received.push(...events))
    await settle()
    return unsubscribe
  }

  it("answers any number of triggers during a cycle with a single follow-up", async () => {
    const unsubscribe = await bootstrap([])
    const release = holdNextRead()

    poller.triggerPoll()
    await settle()
    for (let i = 0; i < 5; i++) poller.triggerPoll()
    await settle()
    expect(resourceReads()).toBe(2)

    release([vm("stopped")])
    await settle()
    expect(resourceReads()).toBe(3)

    await settle()
    expect(resourceReads()).toBe(3)
    unsubscribe()
  })

  it("never sends the state a slower, older cycle read", async () => {
    const received: InventoryEvent[] = []
    const unsubscribe = await bootstrap(received)

    // A cycle reads the guest stopped, then the user starts it and the action
    // triggers again while that read is still out.
    const release = holdNextRead()
    poller.triggerPoll()
    await settle()
    pveFetchMock.mockResolvedValue([vm("running")])
    poller.triggerPoll()
    await settle()

    release([vm("stopped")])
    await settle()

    expect(received).toEqual([expect.objectContaining({ event: "vm:update", vmid: 100, status: "running" })])
    unsubscribe()
  })

  it("skips the interval tick while a cycle runs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] })
    try {
      const release = holdNextRead()
      const unsubscribe = poller.subscribe(() => {})
      await settle()

      vi.advanceTimersByTime(15_000)
      await settle()
      expect(resourceReads()).toBe(1)

      release([vm("stopped")])
      await settle()
      expect(resourceReads()).toBe(1)

      pveFetchMock.mockResolvedValue([vm("stopped")])
      vi.advanceTimersByTime(15_000)
      await settle()
      expect(resourceReads()).toBe(2)
      unsubscribe()
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * roadmap#192: the poll that sees a guest gone or new also corrects the cached
 * inventory, so a reload never brings a destroyed guest back. The vm:removed
 * event alone only reached a tree that was open at the time.
 */
describe("inventoryPoller cache patching", () => {
  async function cacheWith(vmids: number[]) {
    const cache = await import("./inventoryCache")
    cache.invalidateInventoryCache()
    cache.setCachedInventory({
      clusters: [{ id: "connA", nodes: [{ node: "n1", status: "online", guests: vmids.map(vmid => ({ vmid, type: "qemu", node: "n1", status: "running", name: `vm-${vmid}`, template: false })) }] }],
      pbsServers: [], externalHypervisors: [], storageResources: [],
      stats: { totalClusters: 1, totalNodes: 1, totalGuests: vmids.length, onlineNodes: 1, runningGuests: vmids.length, totalPbsServers: 0, totalDatastores: 0, totalBackups: 0 },
    })
    return () => {
      const hit = cache.getInventoryFromCache()
      return hit.status === "miss" ? null : hit.data.clusters[0].nodes[0].guests.map((g: any) => g.vmid)
    }
  }
  const row = (vmid: number) => ({ type: "qemu", vmid, node: "n1", status: "running", name: `vm-${vmid}` })

  it("drops a destroyed guest and adds a created one on the poll that sees it", async () => {
    const cachedVmids = await cacheWith([100, 101])
    await pollTwice([row(100), row(101)], [row(100), row(102)])
    expect(cachedVmids()).toEqual([100, 102])
  })

  it("corrects the cache on the bootstrap poll too, which emits nothing", async () => {
    const cachedVmids = await cacheWith([100, 101])
    pveFetchMock.mockResolvedValue([row(100)])
    const unsubscribe = poller.subscribe(() => {})
    await settle()
    unsubscribe()
    expect(cachedVmids()).toEqual([100])
  })

  it("leaves the cache alone when the read fails", async () => {
    const cachedVmids = await cacheWith([100, 101])
    vi.spyOn(console, "error").mockImplementation(() => {})
    pveFetchMock.mockRejectedValue(new Error("down"))
    const unsubscribe = poller.subscribe(() => {})
    await settle()
    unsubscribe()
    expect(cachedVmids()).toEqual([100, 101])
  })
})
