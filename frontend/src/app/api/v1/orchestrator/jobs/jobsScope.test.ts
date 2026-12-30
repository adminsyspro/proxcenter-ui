/**
 * Task 15 (security): GET /api/v1/orchestrator/jobs used to build its
 * connection perimeter from getSessionPrisma() -- empty for iaas tenants
 * (provider-pool connections reached only via vDC binding), under-inclusive
 * for the provider (excludes MSP-owned connections) -- and, worse, treated
 * a job with NO connectionId/sourceCluster/targetCluster as "no key = pass"
 * instead of denying it. These tests pin the corrected behaviour: provider
 * fleet view unchanged, iaas perimeter follows the narrowed vDC view
 * context (not the wider tenant union), msp uses its owned-connection
 * union, and any job carrying no linkage at all is excluded for everyone
 * except the provider.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callRoute } from "@/__tests__/setup/route-test"

const { getInfraMock, getCurrentTenantIdMock, tenantConnectionIdsMock, findManyMock, migrationFindManyMock, rbacScopeMock } = vi.hoisted(() => ({
  getInfraMock: vi.fn(),
  getCurrentTenantIdMock: vi.fn(),
  tenantConnectionIdsMock: vi.fn(),
  findManyMock: vi.fn(),
  migrationFindManyMock: vi.fn(),
  rbacScopeMock: vi.fn(),
}))

// Keep the real maskingScope (pure function); only stub the scope resolver.
vi.mock("@/lib/tenant/infraScope", async (orig) => ({
  ...(await orig<typeof import("@/lib/tenant/infraScope")>()),
  getTenantInfrastructureScope: (...a: any[]) => getInfraMock(...a),
}))

// getSessionPrisma / DEFAULT_TENANT_ID are unused by the route itself but are
// imported at module scope by @/lib/tasks/sharedTask (sourceTypeLabel,
// TERMINAL_STATUSES), and a partial factory makes those imports throw.
vi.mock("@/lib/tenant", () => ({
  getCurrentTenantId: (...a: any[]) => getCurrentTenantIdMock(...a),
  getTenantConnectionIds: (...a: any[]) => tenantConnectionIdsMock(...a),
  getSessionPrisma: vi.fn(),
  DEFAULT_TENANT_ID: "default",
}))

// The caller's tenant comes from its principal (lib/tenant/iaasGuard); here it
// follows this file's tenant mocks.
vi.mock("@/lib/tenant/iaasGuard", () => ({
  resolveCallerInfraScope: async (opts: { ignoreVdcContext?: boolean } = {}) => {
    const tenantId = await getCurrentTenantIdMock()
    const infra = await getInfraMock(tenantId, { ignoreVdcContext: opts.ignoreVdcContext ?? true })
    return { ok: true, tenantId, infra }
  },
}))

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    connection: { findMany: (...a: any[]) => findManyMock(...a) },
    migrationJob: { findMany: (...a: any[]) => migrationFindManyMock(...a) },
  },
}))

vi.mock("@/lib/rbac", () => ({
  checkPermission: vi.fn().mockResolvedValue(null),
  getCurrentRbacInfraScope: (...a: any[]) => rbacScopeMock(...a),
  PERMISSIONS: { TASKS_VIEW: "tasks.view" },
}))

vi.mock("@/lib/orchestrator/headers", () => ({
  orchestratorHeaders: (extra: Record<string, string> = {}) => extra,
}))

const ALL_CONNS = [
  { id: "c1", name: "cluster-1", baseUrl: "https://pve1.example.com:8006" },
  { id: "c2", name: "cluster-2", baseUrl: "https://pve2.example.com:8006" },
]

findManyMock.mockImplementation(async ({ where }: any) => {
  const ids: string[] = where?.id?.in ?? []
  return ALL_CONNS.filter(c => ids.includes(c.id))
})

const ROLLING_UPDATES = [
  { id: "ru-c1", connection_id: "c1", status: "running", total_nodes: 2, completed_nodes: 1, started_at: "2026-01-01T00:00:00Z" },
  { id: "ru-c2", connection_id: "c2", status: "running", total_nodes: 2, completed_nodes: 1, started_at: "2026-01-01T00:00:00Z" },
  // No connection_id at all -- must be denied for every non-provider caller.
  { id: "ru-none", status: "running", total_nodes: 1, completed_nodes: 0, started_at: "2026-01-01T00:00:00Z" },
]
const DRS_MIGRATIONS = [
  { id: "dm-c1", connection_id: "c1", vmid: 100, vm_name: "vm1", status: "completed", started_at: "2026-01-01T00:00:00Z" },
]

// External hypervisor -> Proxmox migrations live in our DB, not the
// orchestrator (#767). Row shape mirrors the MigrationJob model.
const migrationRow = (over: Record<string, any> = {}) => ({
  id: "mig-c1",
  sourceConnectionId: "vmw-1",
  sourceVmId: "vm-42",
  sourceVmName: "srv-app",
  sourceHost: "esxi-1.lab",
  targetConnectionId: "c1",
  targetNode: "pve-node-01",
  targetVmid: 210,
  config: { sourceType: "vcenter" },
  status: "transferring",
  currentStep: "disk 1/2",
  progress: 42,
  totalDisks: 2,
  currentDisk: 1,
  transferSpeed: "180 MiB/s",
  error: null,
  startedAt: new Date("2026-01-02T00:00:00Z"),
  completedAt: null,
  createdAt: new Date("2026-01-02T00:00:00Z"),
  ...over,
})

const MIGRATION_JOBS = [migrationRow(), migrationRow({ id: "mig-c2", targetConnectionId: "c2" })]

const fetchMock = vi.fn(async (url: string): Promise<{ ok: boolean; json: () => Promise<{ data: unknown[] }> }> => {
  if (url.includes("/rolling-updates")) return { ok: true, json: async () => ({ data: ROLLING_UPDATES }) }
  if (url.includes("/drs/migrations")) return { ok: true, json: async () => ({ data: DRS_MIGRATIONS }) }
  return { ok: true, json: async () => ({ data: [] }) }
})
vi.stubGlobal("fetch", fetchMock)

beforeEach(() => {
  vi.clearAllMocks()
  rbacScopeMock.mockResolvedValue(null)
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes("/rolling-updates")) return { ok: true, json: async () => ({ data: ROLLING_UPDATES }) }
    if (url.includes("/drs/migrations")) return { ok: true, json: async () => ({ data: DRS_MIGRATIONS }) }
    return { ok: true, json: async () => ({ data: [] }) }
  })
  findManyMock.mockImplementation(async ({ where }: any) => {
    const ids: string[] = where?.id?.in ?? []
    return ALL_CONNS.filter(c => ids.includes(c.id))
  })
  // Honour the route's where clause the way Postgres would: no clause means
  // the whole fleet, a targetConnectionId filter narrows to the perimeter.
  migrationFindManyMock.mockImplementation(async ({ where }: any) => {
    const ids: string[] | undefined = where?.targetConnectionId?.in
    return ids ? MIGRATION_JOBS.filter(j => ids.includes(j.targetConnectionId)) : MIGRATION_JOBS
  })
})

describe("GET /api/v1/orchestrator/jobs — tenant scoping", () => {
  it("tasks.view on one cluster lists the operations of that cluster only", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))
    rbacScopeMock.mockResolvedValue({ fullConnections: new Set(["c2"]), nodesByConnection: new Map(), guestDerived: false })

    const { GET } = await import("./route")
    const body = await (await callRoute(GET as any, { method: "GET" })).json()

    expect(body.data.map((j: any) => j.id).sort()).toEqual(["mig-c2", "ru-c2"])
    expect(rbacScopeMock).toHaveBeenCalledWith("tasks.view")
  })

  it("provider: sees the whole fleet, including a job with no connection linkage", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    const ids = body.data.map((j: any) => j.id)
    expect(ids).toContain("ru-c1")
    expect(ids).toContain("ru-c2")
    expect(ids).toContain("ru-none")
    expect(ids).toContain("dm-c1")
  })

  it("iaas: perimeter follows the narrowed vDC view context, not the wider tenant union; unlinked job denied", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-a")
    // Union spans c1+c2 (two vDCs on shared clusters), but the active vDC
    // view context only narrows to c1.
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))
    getInfraMock.mockResolvedValue({
      kind: "iaas",
      vdcScope: { connectionIds: new Set(["c1"]) },
    })

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    const ids = body.data.map((j: any) => j.id)
    // Rolling updates and DRS moves are the provider's operations on the
    // whole shared cluster (roadmap#189): none of them, in or out of the vDC view.
    expect(ids).not.toContain("ru-c1")
    expect(ids).not.toContain("dm-c1")
    expect(ids).not.toContain("ru-c2")
    expect(ids).not.toContain("ru-none")
    expect(ids).toContain("mig-c1")
    expect(body.stats.total).toBe(1)
  })

  it("iaas: a multi-cluster job with one endpoint outside the perimeter is hidden entirely", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-a")
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1"]))
    getInfraMock.mockResolvedValue({
      kind: "iaas",
      vdcScope: { connectionIds: new Set(["c1"]) },
    })

    // Site Recovery plan replicating from the tenant's cluster (c1) to a
    // provider DR cluster outside their perimeter: with refs.some() the job
    // leaked the foreign cluster's name and per-VM results.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/replication/plans") && url.includes("/history")) {
        return { ok: true, json: async () => ({ data: [{ id: "exec-1", type: "failover", status: "completed", started_at: "2026-01-01T00:00:00Z", vm_results: [] }] }) }
      }
      if (url.includes("/replication/plans")) {
        return { ok: true, json: async () => ({ data: [{ id: "plan-1", name: "dr-plan", source_cluster: "c1", target_cluster: "c-provider-dr", last_failover: "2026-01-01T00:00:00Z" }] }) }
      }
      return { ok: true, json: async () => ({ data: [] }) }
    })

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body.data.map((j: any) => j.id)).not.toContain("exec-1")
  })

  it("provider: the same multi-cluster job stays visible in the fleet view", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))

    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/replication/plans") && url.includes("/history")) {
        return { ok: true, json: async () => ({ data: [{ id: "exec-1", type: "failover", status: "completed", started_at: "2026-01-01T00:00:00Z", vm_results: [] }] }) }
      }
      if (url.includes("/replication/plans")) {
        return { ok: true, json: async () => ({ data: [{ id: "plan-1", name: "dr-plan", source_cluster: "c1", target_cluster: "c-provider-dr", last_failover: "2026-01-01T00:00:00Z" }] }) }
      }
      return { ok: true, json: async () => ({ data: [] }) }
    })

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body.data.map((j: any) => j.id)).toContain("exec-1")

    // A failover/failback/test is Site Recovery, not maintenance, and a
    // cluster id that resolves to no connection is named as deleted instead of
    // being printed as a bare cuid.
    const exec = body.data.find((j: any) => j.id === "exec-1")
    expect(exec.type).toBe("site_recovery")
    expect(exec.name).toBe("Failover - dr-plan")
    expect(exec.target).toBe("pve1.example.com")
    expect(exec.detail).toBe("pve1.example.com → Deleted connection (c-provid) (0 VMs)")
  })

  it("provider: an execution scoped to one guest names it, by name or by VMID (ui#943)", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))

    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/replication/plans") && url.includes("/history")) {
        return { ok: true, json: async () => ({ data: [
          { id: "exec-a", type: "failover", status: "completed", started_at: "2026-01-01T00:00:00Z", scope_vmid: 9943, vm_results: [{ vm_id: 9943, vm_name: "i943-a" }] },
          { id: "exec-b", type: "failback", status: "completed", started_at: "2026-01-01T00:00:00Z", scope_vmid: 9944, vm_results: [] },
        ] }) }
      }
      if (url.includes("/replication/plans")) {
        return { ok: true, json: async () => ({ data: [{ id: "plan-1", name: "dr-plan", source_cluster: "c1", target_cluster: "c2", last_failover: "2026-01-01T00:00:00Z" }] }) }
      }
      return { ok: true, json: async () => ({ data: [] }) }
    })

    const { GET } = await import("./route")
    const body = await (await callRoute(GET as any, { method: "GET" })).json()

    expect(body.data.find((j: any) => j.id === "exec-a").name).toBe("Failover - dr-plan (i943-a)")
    expect(body.data.find((j: any) => j.id === "exec-b").name).toBe("Failback - dr-plan (VM 9944)")
  })

  it("provider: external migrations are listed, with the fleet query unfiltered", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    const mig = body.data.find((j: any) => j.id === "mig-c1")
    expect(mig).toBeDefined()
    expect(mig.type).toBe("migration")
    // A pipeline step is neither queued nor terminal: it must read as running.
    expect(mig.status).toBe("running")
    expect(mig.progress).toBe(42)
    expect(mig.name).toBe("Migration - srv-app")
    expect(mig.target).toBe("pve1.example.com")
    expect(mig.detail).toBe("vCenter → pve-node-01 (VMID 210) • disk 1/2")
    expect(mig.metadata.cancellable).toBe(true)
    // what reopens the dialog the run was started from (lib/migration/migrationJobOpen)
    expect(mig.metadata).toMatchObject({ sourceConnectionId: "vmw-1", batchId: null })
    // what the page translates the step from (migrationStepText), and what the
    // cancel confirmation offers for a warm run
    expect(mig.metadata).toMatchObject({ route: "vCenter → pve-node-01 (VMID 210)", migrationStatus: "transferring", migrationType: null, cutoverMode: null, projectedDowntimeSec: null })
    expect(body.data.map((j: any) => j.id)).toContain("mig-c2")
    expect(migrationFindManyMock.mock.calls[0][0].where).toEqual({})
    expect(migrationFindManyMock.mock.calls[0][0].omit).toEqual({ logs: true })
  })

  it("iaas: a migration landing outside the vDC perimeter is not listed", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-a")
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))
    getInfraMock.mockResolvedValue({
      kind: "iaas",
      vdcScope: { connectionIds: new Set(["c1"]) },
    })

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    const ids = body.data.map((j: any) => j.id)
    // Scoped on the target cluster only: the source is an external hypervisor
    // connection a vDC tenant never owns, so requiring it too would hide every
    // migration from them.
    expect(ids).toContain("mig-c1")
    expect(ids).not.toContain("mig-c2")
    // The cluster by its name, never the provider's API host.
    expect(body.data.find((j: any) => j.id === "mig-c1").target).toBe("cluster-1")
    expect(JSON.stringify(body)).not.toContain("pve1.example.com")
    // Its own migrations only: the cluster is shared with other customers.
    expect(migrationFindManyMock.mock.calls[0][0].where).toEqual({ tenantId: "tenant-a", targetConnectionId: { in: ["c1"] } })
  })

  it("maps every terminal migration status and never offers cancel on one", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1"]))

    migrationFindManyMock.mockResolvedValue([
      migrationRow({ id: "m-done", status: "completed", progress: 100, completedAt: new Date("2026-01-02T01:00:00Z") }),
      migrationRow({ id: "m-fail", status: "failed", error: "boom" }),
      migrationRow({ id: "m-cancel", status: "cancelled" }),
      migrationRow({ id: "m-queued", status: "pending", progress: 0 }),
      migrationRow({ id: "m-warm", status: "delta_sync" }),
    ])

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    const body = await res.json()
    const byId = new Map<string, any>(body.data.map((j: any) => [j.id, j] as [string, any]))

    expect(byId.get("m-done").status).toBe("success")
    expect(byId.get("m-fail").status).toBe("failed")
    expect(byId.get("m-fail").metadata.error).toBe("boom")
    expect(byId.get("m-cancel").status).toBe("cancelled")
    expect(byId.get("m-queued").status).toBe("pending")
    expect(byId.get("m-warm").status).toBe("running")

    for (const id of ["m-done", "m-fail", "m-cancel"]) {
      expect(byId.get(id).metadata.cancellable).toBe(false)
    }
    expect(byId.get("m-warm").metadata.cancellable).toBe(true)

    // currentStep repeats the status on a finished job: don't echo it.
    expect(byId.get("m-done").detail).toBe("vCenter → pve-node-01 (VMID 210)")
    expect(byId.get("m-warm").detail).toBe("vCenter → pve-node-01 (VMID 210) • disk 1/2")

    // Stats must count them like any other job.
    expect(body.stats.total).toBeGreaterThanOrEqual(5)
    expect(body.stats.failed).toBeGreaterThanOrEqual(2) // failed + cancelled
  })

  it("a database error on the migration query does not break the rest of the page", async () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))
    migrationFindManyMock.mockRejectedValue(new Error("relation does not exist"))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    expect(body.data.map((j: any) => j.id)).toContain("ru-c1")
    expect(body.data.some((j: any) => j.type === "migration")).toBe(false)
  })

  it("msp: perimeter uses the owned-connection union (no vDC narrowing)", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-msp")
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1"]))
    getInfraMock.mockResolvedValue({ kind: "msp", connectionIds: new Set(["c1"]) })

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    const body = await res.json()
    const ids = body.data.map((j: any) => j.id)
    expect(ids).toContain("ru-c1")
    expect(ids).not.toContain("ru-c2")
    expect(ids).not.toContain("ru-none")
  })
})

/**
 * #818: a DRS migration used to be published with a constant 50% progress
 * whenever its status was "running". Combined with an orchestrator-side row
 * that nothing reconciled, that displayed finished migrations as "In progress,
 * 50%" forever in the shared task footer and the Task Center.
 *
 * These live in this file rather than a new one on purpose: they need the exact
 * same harness (fetch, prisma, tenant scope and RBAC mocks) as the scoping
 * tests above, and duplicating it would be the worse trade.
 */
describe("GET /api/v1/orchestrator/jobs — DRS migration progress", () => {
  const asProvider = () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))
  }

  const isProgressUrl = (url: string) => url.includes("/drs/migrations/") && url.endsWith("/progress")

  const drsFetch = (migrations: any[], progress: (url: string) => any) => async (url: string) => {
    if (isProgressUrl(url)) return progress(url)
    if (url.includes("/drs/migrations")) return { ok: true, json: async () => ({ data: migrations }) }
    return { ok: true, json: async () => ({ data: [] }) }
  }

  const runningMigration = (over: Record<string, any> = {}) => ({
    id: "dm-run",
    connection_id: "c1",
    vmid: 100,
    vm_name: "vm1",
    source_node: "node12",
    target_node: "node11",
    status: "running",
    started_at: "2026-01-01T00:00:00Z",
    ...over,
  })

  const drsJobs = (body: any) => body.data.filter((j: any) => j.type === "drs")

  it("publishes the real PVE progress of a running migration, never a constant 50", async () => {
    asProvider()
    fetchMock.mockImplementation(drsFetch(
      [runningMigration()],
      async () => ({ ok: true, json: async () => ({ progress: 37, status: "running" }) }),
    ))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    const body = await res.json()

    const job = drsJobs(body).find((j: any) => j.id === "dm-run")
    expect(job.status).toBe("running")
    expect(job.progress).toBe(37)
  })

  it("leaves the progress unknown (0, an indeterminate bar) when the lookup fails", async () => {
    asProvider()
    fetchMock.mockImplementation(drsFetch(
      [runningMigration()],
      async () => ({ ok: false, json: async () => ({}) }),
    ))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    const body = await res.json()

    expect(drsJobs(body).find((j: any) => j.id === "dm-run").progress).toBe(0)
  })

  it("never asks for the progress of a migration that already ended", async () => {
    asProvider()
    fetchMock.mockImplementation(drsFetch(
      [
        runningMigration({ id: "dm-done", status: "completed", completed_at: "2026-01-01T00:10:00Z" }),
        runningMigration({ id: "dm-ko", status: "failed", error: "timeout" }),
      ],
      async () => ({ ok: true, json: async () => ({ progress: 42 }) }),
    ))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    const body = await res.json()

    expect(fetchMock.mock.calls.filter(([url]: any[]) => isProgressUrl(url))).toHaveLength(0)
    expect(drsJobs(body).find((j: any) => j.id === "dm-done").progress).toBe(100)
    expect(drsJobs(body).find((j: any) => j.id === "dm-ko").progress).toBe(0)
  })

  it("bounds the fan-out: this route is polled from every page by the task footer", async () => {
    asProvider()
    const many = Array.from({ length: 12 }, (_, i) => runningMigration({ id: `dm-${i}`, vmid: 100 + i }))
    fetchMock.mockImplementation(drsFetch(
      many,
      async () => ({ ok: true, json: async () => ({ progress: 12 }) }),
    ))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    const body = await res.json()

    const lookups = fetchMock.mock.calls.filter(([url]: any[]) => isProgressUrl(url))
    expect(lookups.length).toBeGreaterThan(0)
    expect(lookups.length).toBeLessThanOrEqual(8)
    // Every row is still listed, the ones past the cap simply carry no
    // progress rather than being dropped.
    expect(drsJobs(body)).toHaveLength(12)
  })

  it("does not ask for the progress of a migration outside the caller's perimeter", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-a")
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1"]))
    getInfraMock.mockResolvedValue({ kind: "iaas", vdcScope: { connectionIds: new Set(["c1"]) } })

    fetchMock.mockImplementation(drsFetch(
      [runningMigration({ id: "dm-foreign", connection_id: "c2" })],
      async () => ({ ok: true, json: async () => ({ progress: 88 }) }),
    ))

    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    const body = await res.json()

    expect(fetchMock.mock.calls.filter(([url]: any[]) => isProgressUrl(url))).toHaveLength(0)
    expect(body.data.map((j: any) => j.id)).not.toContain("dm-foreign")
  })
})

/**
 * roadmap#287: the route used to sort every row newest first and keep the
 * first 50, whatever their status, and two of its sources were themselves
 * read 50 rows at a time. A migration still running vanished from the Task
 * Center once 50 newer rows existed (a host maintenance writes one per
 * guest), while the Running card still counted it. Same harness as above.
 */
describe("GET /api/v1/orchestrator/jobs — history cap (roadmap#287)", () => {
  const asProvider = () => {
    getCurrentTenantIdMock.mockResolvedValue("default")
    getInfraMock.mockResolvedValue({ kind: "provider" })
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1", "c2"]))
  }

  const at = (minute: number) => new Date(Date.UTC(2026, 11, 5, 8, minute)).toISOString()
  const drsRow = (id: string, status: string, minute: number) =>
    ({ id, connection_id: "c1", vmid: 100, vm_name: id, status, started_at: at(minute) })
  // 60 evacuation moves, all started after the long migration (minute 0).
  const evacuation = Array.from({ length: 60 }, (_, i) => drsRow(`evac-${i}`, "completed", 59 - i))
  const longMigration = drsRow("dm-long", "running", 0)

  const drsSources = (list: any[], active: () => Promise<any>) => async (url: string) => {
    if (url.endsWith("/progress")) return { ok: true, json: async () => ({ progress: 30 }) }
    if (url.includes("/drs/migrations/active")) return active()
    if (url.includes("/drs/migrations")) return { ok: true, json: async () => list }
    return { ok: true, json: async () => ({ data: [] }) }
  }

  const get = async () => {
    const { GET } = await import("./route")
    const res = await callRoute(GET as any, { method: "GET" })
    expect(res.status).toBe(200)

    return res.json()
  }

  it("lists a running DRS migration that 50 newer ones pushed out of the orchestrator's page", async () => {
    asProvider()
    migrationFindManyMock.mockResolvedValue([])
    // The orchestrator's latest 50 no longer hold it; its in-flight set does.
    fetchMock.mockImplementation(drsSources(evacuation.slice(0, 50), async () => ({ ok: true, json: async () => [longMigration] })))

    const body = await get()

    expect(fetchMock.mock.calls.some(([url]: any[]) => String(url).endsWith("/drs/migrations/active"))).toBe(true)
    expect(body.data[0]).toMatchObject({ id: "dm-long", status: "running", progress: 30 })
    expect(body.data.filter((j: any) => j.status === "success")).toHaveLength(50)
    expect(body.data.filter((j: any) => j.status === "running")).toHaveLength(body.stats.running)
  })

  it("keeps the running row when the merged list holds more than 50 newer rows", async () => {
    asProvider()
    migrationFindManyMock.mockResolvedValue([])
    // Same rows in both reads: each is listed once.
    fetchMock.mockImplementation(drsSources([...evacuation, longMigration], async () => ({ ok: true, json: async () => [longMigration] })))

    const body = await get()
    const ids = body.data.map((j: any) => j.id)

    expect(ids.filter((id: string) => id === "dm-long")).toHaveLength(1)
    expect(ids[0]).toBe("dm-long")
    // The history stays capped at 50, newest first.
    expect(ids.slice(1)).toEqual(evacuation.slice(0, 50).map(m => m.id))
    expect(body.stats.total).toBe(61)
  })

  it("still lists the latest migrations when the in-flight set cannot be read", async () => {
    asProvider()
    migrationFindManyMock.mockResolvedValue([])
    fetchMock.mockImplementation(drsSources(evacuation.slice(0, 50), async () => { throw new Error("connection reset") }))

    const body = await get()

    expect(body.data.filter((j: any) => j.type === "drs")).toHaveLength(50)
  })

  it("lists an external migration still running behind 50 newer finished ones", async () => {
    asProvider()
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ data: [] }) }))
    const finished = Array.from({ length: 50 }, (_, i) => migrationRow({
      id: `mig-done-${i}`, status: "completed", createdAt: new Date(at(59 - i)), startedAt: new Date(at(59 - i)),
    }))
    const stillRunning = migrationRow({ id: "mig-long", status: "transferring", createdAt: new Date(at(0)), startedAt: new Date(at(0)) })
    migrationFindManyMock.mockImplementation(async ({ where }: any) => (where?.status ? [stillRunning] : finished))

    const body = await get()

    const unfinishedQuery = migrationFindManyMock.mock.calls.map(([args]: any[]) => args).find((args: any) => args.where?.status)
    expect(unfinishedQuery.where.status).toEqual({ notIn: ["completed", "failed", "cancelled"] })
    expect(unfinishedQuery.take).toBeGreaterThan(0)
    expect(body.data[0]).toMatchObject({ id: "mig-long", type: "migration", status: "running" })
    expect(body.data).toHaveLength(51)
  })

  it("keeps the unfinished-runs read inside the caller's perimeter", async () => {
    getCurrentTenantIdMock.mockResolvedValue("tenant-a")
    tenantConnectionIdsMock.mockResolvedValue(new Set(["c1"]))
    getInfraMock.mockResolvedValue({ kind: "iaas", vdcScope: { connectionIds: new Set(["c1"]) } })
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ data: [] }) }))
    migrationFindManyMock.mockResolvedValue([])

    await get()

    for (const [args] of migrationFindManyMock.mock.calls as any[]) {
      expect(args.where).toMatchObject({ tenantId: "tenant-a", targetConnectionId: { in: ["c1"] } })
    }
  })
})
