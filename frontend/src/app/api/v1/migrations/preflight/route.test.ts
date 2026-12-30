import { describe, it, expect, vi, beforeEach } from "vitest"

// RBAC allows; the route gates on VM_MIGRATE.
vi.mock("@/lib/rbac", () => ({
  getCurrentRbacInfraScope: vi.fn(async () => null),
  checkPermission: vi.fn(async () => null),
  PERMISSIONS: { VM_MIGRATE: "vm.migrate", CONNECTION_VIEW: "connection.view" },
}))
// v2v-preflight is the default action; stub all its exports the route imports.
vi.mock("@/lib/migration/v2v-preflight", () => ({
  runV2vPreflight: vi.fn(async () => ({ ssh: true, errors: [] })),
  installV2vPackages: vi.fn(async () => ({ success: true })),
  installVirtV2vBackport: vi.fn(async () => ({ success: true, output: "virt-v2v 2.6.0-1+deb13u1~proxcenter1 installed (Windows Server 2025 support)" })),
  startVirtioWinDownload: vi.fn(async () => ({ success: true })),
  checkVirtioWinProgress: vi.fn(async () => ({ done: true })),
}))
// The warm go/no-go helper — the new action under test.
vi.mock("@/lib/migration/warm/vddk-preflight", () => ({
  runWarmNodePreflight: vi.fn(async () => ({ ok: true, missing: [] })),
}))
// #1000: the guest conversion readiness rides along with the VMware warm check.
vi.mock("@/lib/migration/warm/guest-conversion-node", () => ({
  checkGuestConversionNode: vi.fn(async () => ({ linux: [], windows: ["the VirtIO drivers for Windows (/usr/share/virtio-win/virtio-win.iso)"] })),
}))
vi.mock("@/lib/migration/warm/xcpng-node-preflight", () => ({
  runXcpngWarmNodePreflight: vi.fn(async () => ({ ok: true, missing: [] })),
}))
vi.mock("@/lib/migration/warm/target-space", () => ({
  checkTargetStorageSpace: vi.fn(),
}))
// roadmap#53: the copy-address probe from the node; the address grammar check stays real.
const readIfaces = vi.hoisted(() => vi.fn())
const scope = vi.hoisted(() => ({ tenant: "default", infra: { kind: "provider" } as any }))
vi.mock("@/lib/tenant", () => ({ getCurrentTenantId: vi.fn(async () => scope.tenant), getSessionPrisma: vi.fn(async () => ({ session: true })) }))
vi.mock("@/lib/tenant/infraScope", async (orig) => ({
  ...(await orig<typeof import("@/lib/tenant/infraScope")>()),
  getTenantInfrastructureScope: vi.fn(async () => scope.infra),
}))
vi.mock("@/lib/vmware/copy-interfaces-server", () => ({ readVmCopyInterfaces: (...a: any[]) => readIfaces(...a) }))
vi.mock("@/lib/migration/warm/nfc-reachability", async (io) => {
  const actual = await io<typeof import("@/lib/migration/warm/nfc-reachability")>()
  return { ...actual, runWarmCopyReachability: vi.fn() }
})
// Cold vCenter source: the test lease and the probe live in cold-source-reach.
const coldReach = vi.hoisted(() => vi.fn())
vi.mock("@/lib/migration/cold-source-reach", () => ({ checkColdSourceReach: (...a: any[]) => coldReach(...a) }))
vi.mock("@/lib/db/prisma", () => ({
  prisma: { connection: { findUnique: vi.fn(async () => ({ type: "vmware" })) } },
}))

import { POST } from "./route"
import { callRoute, readJson } from "@/__tests__/setup/route-test"
import { runWarmNodePreflight } from "@/lib/migration/warm/vddk-preflight"
import { installVirtV2vBackport, runV2vPreflight } from "@/lib/migration/v2v-preflight"
import { runXcpngWarmNodePreflight } from "@/lib/migration/warm/xcpng-node-preflight"
import { checkTargetStorageSpace, type TargetSpaceResult } from "@/lib/migration/warm/target-space"
import { runWarmCopyReachability } from "@/lib/migration/warm/nfc-reachability"
const mockReach = runWarmCopyReachability as unknown as ReturnType<typeof vi.fn>
import { prisma } from "@/lib/db/prisma"

const mockWarm = runWarmNodePreflight as unknown as ReturnType<typeof vi.fn>
const mockV2v = runV2vPreflight as unknown as ReturnType<typeof vi.fn>
const mockSpace = vi.mocked(checkTargetStorageSpace)
const mockSource = prisma.connection.findUnique as unknown as ReturnType<typeof vi.fn>
const spaceVerdict: TargetSpaceResult = {
  storage: "ZFS-Pool", type: "zfspool", availableBytes: 12 * 1024 ** 3,
  requiredBytes: 16 * 1024 ** 3, sufficient: false,
}
const warmBody = {
  action: "warm-check", sourceConnectionId: "src", targetConnectionId: "c1", targetNode: "pve1",
}

beforeEach(() => {
  readIfaces.mockReset()
  vi.clearAllMocks()
  mockSource.mockResolvedValue({ type: "vmware" })
  mockSpace.mockResolvedValue(spaceVerdict)
})

describe("POST /api/v1/migrations/preflight — warm-check action", () => {
  it("returns target space alongside the VDDK runtime verdict", async () => {
    const res = await callRoute(POST, {
      body: { ...warmBody, targetStorage: "ZFS-Pool", requiredDiskBytes: spaceVerdict.requiredBytes },
    })

    expect(res.status).toBe(200)
    expect(mockSource).toHaveBeenCalledWith({ where: { id: "src" }, select: { type: true } })
    expect(mockSpace).toHaveBeenCalledExactlyOnceWith("c1", "pve1", "ZFS-Pool", spaceVerdict.requiredBytes)
    expect(await res.json()).toEqual({ ok: true, missing: [], kind: "vddk", vddkSetupAvailable: true, space: spaceVerdict, guestConversion: { linux: [], windows: ["the VirtIO drivers for Windows (/usr/share/virtio-win/virtio-win.iso)"] } })
    expect(runXcpngWarmNodePreflight).not.toHaveBeenCalled()
  })

  it("omits space and does not check storage when targetStorage is absent", async () => {
    const res = await callRoute(POST, { body: { ...warmBody, requiredDiskBytes: spaceVerdict.requiredBytes } })

    expect(res.status).toBe(200)
    expect(mockSpace).not.toHaveBeenCalled()
    const json = await res.json()
    expect(json.kind).toBe("vddk")
    expect(json.space).toBeUndefined()
    expect(json).not.toHaveProperty("space")
  })

  it.each([-1, "abc"])("clamps requiredDiskBytes %j to zero", async (requiredDiskBytes) => {
    const res = await callRoute(POST, { body: { ...warmBody, targetStorage: "ZFS-Pool", requiredDiskBytes } })

    expect(res.status).toBe(200)
    expect(mockSpace).toHaveBeenCalledExactlyOnceWith("c1", "pve1", "ZFS-Pool", 0)
    expect((await res.json()).space).toEqual(spaceVerdict)
  })

  it("returns target space alongside the NBD runtime verdict for an XCP-ng source", async () => {
    mockSource.mockResolvedValueOnce({ type: "xcpng" })
    const res = await callRoute(POST, {
      body: { ...warmBody, targetStorage: "ZFS-Pool", requiredDiskBytes: spaceVerdict.requiredBytes },
    })

    expect(res.status).toBe(200)
    expect(mockSpace).toHaveBeenCalledExactlyOnceWith("c1", "pve1", "ZFS-Pool", spaceVerdict.requiredBytes)
    expect(runXcpngWarmNodePreflight).toHaveBeenCalledExactlyOnceWith("c1", "pve1")
    expect(mockWarm).not.toHaveBeenCalled()
    expect(await res.json()).toEqual({
      ok: true, missing: [], kind: "nbd", vddkSetupAvailable: false, space: spaceVerdict,
      // #1000: the guest conversion is offered on XCP-ng warm too
      guestConversion: { linux: [], windows: ["the VirtIO drivers for Windows (/usr/share/virtio-win/virtio-win.iso)"] },
    })
  })

  it("dispatches warm-check to runWarmNodePreflight and returns its go/no-go verbatim", async () => {
    mockWarm.mockResolvedValueOnce({ ok: false, missing: ["vddk-plugin", "vddk-lib"], error: "node not prepared" })
    const res = await callRoute(POST, { body: { action: "warm-check", targetConnectionId: "c1", targetNode: "pve1" } })
    expect(res.status).toBe(200)
    expect(mockWarm).toHaveBeenCalledWith("c1", "pve1", undefined)
    const json = await readJson<{ ok: boolean; missing: string[] }>(res)
    expect(json?.ok).toBe(false)
    expect(json?.missing).toContain("vddk-plugin")
    // the guest conversion readiness is reported, and advisory only
    expect((json as any)?.guestConversion).toEqual({ linux: [], windows: ["the VirtIO drivers for Windows (/usr/share/virtio-win/virtio-win.iso)"] })
    // Must NOT fall through to the v2v preflight.
    expect(mockV2v).not.toHaveBeenCalled()
  })

  it("threads vddkLibdir through so the check uses the migration's libdir", async () => {
    mockWarm.mockResolvedValueOnce({ ok: true, missing: [] })
    const res = await callRoute(POST, {
      body: { action: "warm-check", targetConnectionId: "c1", targetNode: "pve1", vddkLibdir: "/usr/lib/vmware-vix-disklib" },
    })
    expect(res.status).toBe(200)
    expect(mockWarm).toHaveBeenCalledWith("c1", "pve1", "/usr/lib/vmware-vix-disklib")
    const json = await readJson<{ ok: boolean }>(res)
    expect(json?.ok).toBe(true)
  })

  // roadmap#53: reachability of the VMkernel adapter the copy will use.
  // roadmap#53: reachability of the VMkernel adapter the copy will use. The
  // address comes from vSphere for the adapter named, never from the request.
  const ifaces = (source: "esxi" | "vcenter") => ({
    hostName: "esxi1", source, connectionHost: "vcenter.corp.local", defaultDevice: "vmk0",
    vnics: [{ device: "vmk0", address: "10.42.0.21", services: ["management"] }, { device: "vmk2", address: "10.42.53.21", services: [] }],
  })
  const copyBody = { ...warmBody, sourceConnectionId: "src", sourceVmId: "vm-14" }

  it("probes the address vSphere reports for the chosen adapter, with 443 only for a direct ESXi source", async () => {
    readIfaces.mockResolvedValueOnce(ifaces("esxi"))
    const verdict = { address: "10.42.53.21", ports: { 902: true, 443: true }, ok: true }
    mockReach.mockResolvedValueOnce(verdict)
    const res = await callRoute(POST, { body: { ...copyBody, copyVmk: "vmk2", copyAddress: "192.168.0.66" } })
    expect(res.status).toBe(200)
    expect(readIfaces).toHaveBeenCalledWith(expect.anything(), "src", "vm-14")
    // a copyAddress sent by the browser is ignored: the node probes the host's own adapter
    expect(mockReach).toHaveBeenCalledExactlyOnceWith("c1", "pve1", "10.42.53.21", true, undefined)
    expect((await readJson<{ copy: unknown }>(res))?.copy).toEqual(verdict)

    readIfaces.mockResolvedValueOnce(ifaces("vcenter"))
    mockReach.mockResolvedValueOnce({ address: "10.42.0.21", ports: { 902: false }, ok: false })
    const res2 = await callRoute(POST, { body: { ...copyBody, copyVmk: "vmk0" } })
    // roadmap#175: on a vCenter source the node also probes the vCenter on 443
    expect(mockReach).toHaveBeenLastCalledWith("c1", "pve1", "10.42.0.21", false, "vcenter.corp.local")
    expect((await readJson<{ copy: { ok: boolean } }>(res2))?.copy.ok).toBe(false)
  })

  it("omits the copy verdict without an adapter, rejects a malformed one, and never probes an unknown adapter", async () => {
    const res = await callRoute(POST, { body: warmBody })
    expect(mockReach).not.toHaveBeenCalled()
    expect("copy" in ((await res.json()) as object)).toBe(false)

    for (const bad of [{ ...copyBody, copyVmk: "vmk0; reboot" }, { ...copyBody, copyVmk: "vmk0", sourceVmId: undefined }]) {
      expect((await callRoute(POST, { body: bad })).status).toBe(400)
    }

    readIfaces.mockResolvedValueOnce(ifaces("esxi"))
    const unknown = await callRoute(POST, { body: { ...copyBody, copyVmk: "vmk9" } })
    expect((await readJson<{ copy: { ok: boolean } }>(unknown))?.copy.ok).toBe(false)
    expect(mockReach).not.toHaveBeenCalled()

    readIfaces.mockRejectedValueOnce(new Error("vCenter unreachable"))
    const failed = await callRoute(POST, { body: { ...copyBody, copyVmk: "vmk2" } })
    expect(failed.status).toBe(200)
    expect((await readJson<{ copy: { ok: boolean; error: string } }>(failed))?.copy).toMatchObject({ ok: false, error: "vCenter unreachable" })
  })

  it("runs nothing for a vDC tenant, nor for an MSP outside its own clusters (404)", async () => {
    try {
      scope.tenant = "t1"
      for (const infra of [{ kind: "iaas", vdcScope: {} }, { kind: "msp", connectionIds: new Set(["c1"]) }]) {
        scope.infra = infra
        const res = await callRoute(POST, { body: { ...warmBody, sourceConnectionId: "src", sourceVmId: "vm-14", copyVmk: "vmk2" } })
        expect(res.status).toBe(404)
      }
      expect(mockWarm).not.toHaveBeenCalled()
      expect(readIfaces).not.toHaveBeenCalled()
    } finally {
      scope.tenant = "default"
      scope.infra = { kind: "provider" }
    }
  })

  it("probes an adapter only for a caller who may view the source connection", async () => {
    const { checkPermission } = await import("@/lib/rbac")
    vi.mocked(checkPermission).mockImplementation(async (perm: string) => (perm === "connection.view" ? Response.json({ error: "denied" }, { status: 403 }) as any : null))
    try {
      const res = await callRoute(POST, { body: { ...copyBody, copyVmk: "vmk2" } })
      expect(res.status).toBe(403)
      expect(checkPermission).toHaveBeenCalledWith("connection.view", "connection", "src")
      expect(readIfaces).not.toHaveBeenCalled()
      expect(mockReach).not.toHaveBeenCalled()
      // without an adapter the preflight does not need it
      expect((await callRoute(POST, { body: warmBody })).status).toBe(200)
    } finally {
      vi.mocked(checkPermission).mockImplementation(async () => null)
    }
  })

  it("probes the host's default adapter when none is named, and only reports a probe that ran", async () => {
    readIfaces.mockResolvedValueOnce(ifaces("vcenter"))
    const verdict = { address: "10.42.0.21", ports: { 902: false }, ok: false, vcenter: { host: "vcenter.corp.local", resolved: true, open: true } }
    mockReach.mockResolvedValueOnce(verdict)
    const res = await callRoute(POST, { body: copyBody })
    expect(mockReach).toHaveBeenCalledExactlyOnceWith("c1", "pve1", "10.42.0.21", false, "vcenter.corp.local")
    expect((await readJson<{ copy: unknown }>(res))?.copy).toEqual({ ...verdict, device: "vmk0" })

    // the probe could not run (SSH), the adapters could not be read, no addressed default: no verdict
    readIfaces.mockResolvedValueOnce(ifaces("esxi"))
    mockReach.mockResolvedValueOnce({ address: "10.42.0.21", ports: {}, ok: false, error: "ssh down" })
    readIfaces.mockRejectedValueOnce(new Error("vCenter unreachable"))
    readIfaces.mockResolvedValueOnce({ ...ifaces("esxi"), defaultDevice: undefined })
    for (let i = 0; i < 3; i++) {
      const r = await callRoute(POST, { body: copyBody })
      expect(r.status).toBe(200)
      expect("copy" in ((await r.json()) as object)).toBe(false)
    }
  })

  it("skips the default probe for a caller who may not view the source, and for a non VMware source", async () => {
    const { checkPermission } = await import("@/lib/rbac")
    vi.mocked(checkPermission).mockImplementation(async (perm: string) => (perm === "connection.view" ? Response.json({ error: "denied" }, { status: 403 }) as any : null))
    try {
      const res = await callRoute(POST, { body: copyBody })
      expect(res.status).toBe(200)
      expect(readIfaces).not.toHaveBeenCalled()
    } finally {
      vi.mocked(checkPermission).mockImplementation(async () => null)
    }
    mockSource.mockResolvedValue({ type: "hyperv" })
    await callRoute(POST, { body: copyBody })
    expect(readIfaces).not.toHaveBeenCalled()
  })

  it("reads the source adapters through the tenant-scoped client", async () => {
    readIfaces.mockResolvedValueOnce(ifaces("esxi"))
    mockReach.mockResolvedValueOnce({ address: "10.42.53.21", ports: { 902: true, 443: true }, ok: true })
    await callRoute(POST, { body: { ...copyBody, copyVmk: "vmk2" } })
    expect(readIfaces).toHaveBeenCalledWith({ session: true }, "src", "vm-14")
  })

  it("400s when targetConnectionId/targetNode are missing", async () => {
    const res = await callRoute(POST, { body: { action: "warm-check" } })
    expect(res.status).toBe(400)
    expect(mockWarm).not.toHaveBeenCalled()
  })

  // roadmap#177: "Prepare this node" installs OpenVDDK in its own directory, no token involved.
  it("offers the automated setup for OpenVDDK's directory", async () => {
    mockWarm.mockResolvedValueOnce({ ok: false, missing: ["vddk-lib"], error: "node not prepared", libdir: "/usr/lib/openvddk" })
    const res = await callRoute(POST, { body: { action: "warm-check", targetConnectionId: "c1", targetNode: "pve1" } })
    const json = await readJson<{ vddkSetupAvailable?: boolean; libdir?: string }>(res)
    expect(json?.vddkSetupAvailable).toBe(true)
    expect(json?.libdir).toBe("/usr/lib/openvddk")
    expect(mockWarm).toHaveBeenCalledWith("c1", "pve1", undefined)
  })

  it("refuses a library directory ProxCenter does not know, before the node is reached", async () => {
    const res = await callRoute(POST, { body: { action: "warm-check", targetConnectionId: "c1", targetNode: "pve1", vddkLibdir: "/opt/vddk" } })
    expect(res.status).toBe(400)
    expect((await readJson<any>(res))?.error).toContain("vddkLibdir")
    expect(mockWarm).not.toHaveBeenCalled()
  })

  it("never offers the setup for an explicit libdir, which may be a Broadcom VDDK", async () => {
    mockWarm.mockResolvedValueOnce({ ok: false, missing: ["vddk-lib"], libdir: "/usr/lib/vmware-vix-disklib" })
    const res = await callRoute(POST, { body: { action: "warm-check", targetConnectionId: "c1", targetNode: "pve1", vddkLibdir: "/usr/lib/vmware-vix-disklib" } })
    const json = await readJson<{ vddkSetupAvailable?: boolean }>(res)
    expect(json?.vddkSetupAvailable).toBe(false)
  })

  it("leaves the default v2v preflight path intact", async () => {
    const res = await callRoute(POST, { body: { targetConnectionId: "c1", targetNode: "pve1", requiredDiskBytes: 100 } })
    expect(res.status).toBe(200)
    expect(mockV2v).toHaveBeenCalled()
    expect(mockWarm).not.toHaveBeenCalled()
  })
})

// #317 lot 2: the review step sends the disks of one VM to several storages,
// and asks the free space of each against what the disks bound for it need.
describe("POST /api/v1/migrations/preflight: storage-space action", () => {
  const body = { action: "storage-space", targetConnectionId: "c1", targetNode: "pve1" }
  const need = (storage: string, requiredBytes: number) => ({ storage, requiredBytes })

  it("checks every storage against its own need and answers one verdict per entry, in order", async () => {
    mockSpace.mockImplementation(async (_conn, _node, storage, requiredBytes) => ({ storage, type: "zfspool", availableBytes: 50, requiredBytes, sufficient: requiredBytes <= 40 }))
    const res = await callRoute(POST, { body: { ...body, needs: [need("ZFS-Pool", 10), need("san-lvm", 0), need("slow", 45)] } })
    expect(res.status).toBe(200)
    expect(mockSpace).toHaveBeenCalledTimes(3)
    expect(mockSpace).toHaveBeenCalledWith("c1", "pve1", "ZFS-Pool", 10)
    expect(mockSpace).toHaveBeenCalledWith("c1", "pve1", "san-lvm", 0)
    expect(await res.json()).toEqual({ spaces: [
      { storage: "ZFS-Pool", type: "zfspool", availableBytes: 50, requiredBytes: 10, sufficient: true },
      { storage: "san-lvm", type: "zfspool", availableBytes: 50, requiredBytes: 0, sufficient: true },
      { storage: "slow", type: "zfspool", availableBytes: 50, requiredBytes: 45, sufficient: false },
    ] })
    // its own action: neither node preflight runs
    expect(mockWarm).not.toHaveBeenCalled()
    expect(mockV2v).not.toHaveBeenCalled()
  })

  it.each([
    ["no needs", {}],
    ["an empty list", { needs: [] }],
    ["more than 64 entries", { needs: Array.from({ length: 65 }, (_, i) => need(`s${i}`, 1)) }],
    ["a storage name outside the PVE grammar", { needs: [need("pool; rm -rf /", 1)] }],
    ["a negative size", { needs: [need("ZFS-Pool", -1)] }],
    ["a size that is not a number", { needs: [{ storage: "ZFS-Pool", requiredBytes: "10" }] }],
    ["a missing size", { needs: [{ storage: "ZFS-Pool" }] }],
    ["an entry that is not an object", { needs: ["ZFS-Pool"] }],
  ])("400s on %s and checks nothing", async (_label, extra) => {
    const res = await callRoute(POST, { body: { ...body, ...extra } })
    expect(res.status).toBe(400)
    expect(mockSpace).not.toHaveBeenCalled()
  })

  it("applies the migrate right and the tenant scope of warm-check, before reading anything", async () => {
    const { checkPermission } = await import("@/lib/rbac")
    vi.mocked(checkPermission).mockImplementationOnce(async () => Response.json({ error: "denied" }, { status: 403 }) as any)
    expect((await callRoute(POST, { body: { ...body, needs: [need("ZFS-Pool", 1)] } })).status).toBe(403)
    expect(checkPermission).toHaveBeenCalledWith("vm.migrate")
    try {
      scope.tenant = "t1"
      for (const infra of [{ kind: "iaas", vdcScope: {} }, { kind: "msp", connectionIds: new Set(["other"]) }]) {
        scope.infra = infra
        expect((await callRoute(POST, { body: { ...body, needs: [need("ZFS-Pool", 1)] } })).status).toBe(404)
      }
    } finally {
      scope.tenant = "default"
      scope.infra = { kind: "provider" }
    }
    expect(mockSpace).not.toHaveBeenCalled()
  })
})

describe("POST /api/v1/migrations/preflight: install-virt-v2v-backport action (#1173)", () => {
  it("installs the Windows Server 2025 backport on the node and answers its result, without running a preflight", async () => {
    const res = await callRoute(POST, { body: { action: "install-virt-v2v-backport", targetConnectionId: "c1", targetNode: "pve3" } })
    expect(res.status).toBe(200)
    expect(vi.mocked(installVirtV2vBackport)).toHaveBeenCalledWith("c1", "pve3")
    expect(await res.json()).toEqual({ success: true, output: "virt-v2v 2.6.0-1+deb13u1~proxcenter1 installed (Windows Server 2025 support)" })
    expect(mockV2v).not.toHaveBeenCalled()
  })
})

describe("POST /api/v1/migrations/preflight — cold-source-check action", () => {
  const coldBody = { action: "cold-source-check", sourceConnectionId: "src", sourceVmId: "vm-20446", targetConnectionId: "c1", targetNode: "pve3" }

  it("tests the download address of the source VM from the node, through the tenant-scoped client", async () => {
    const verdict = { status: "blocked", node: "pve3", endpoints: [{ host: "10.42.0.22", port: 443, resolved: true, open: false }], message: "m" }
    coldReach.mockResolvedValueOnce(verdict)
    const res = await callRoute(POST, { body: coldBody })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual(verdict)
    expect(coldReach).toHaveBeenCalledWith({ prisma: { session: true }, sourceConnectionId: "src", sourceVmId: "vm-20446", targetConnectionId: "c1", node: "pve3" })
    expect(mockV2v).not.toHaveBeenCalled()
  })

  it("refuses a request without a valid source VM", async () => {
    for (const bad of [{ ...coldBody, sourceVmId: undefined }, { ...coldBody, sourceVmId: "vm 1;" }, { ...coldBody, sourceConnectionId: undefined }]) {
      expect((await callRoute(POST, { body: bad })).status).toBe(400)
    }
    expect(coldReach).not.toHaveBeenCalled()
  })

  it("needs the right to view the source connection it opens a lease on", async () => {
    const { checkPermission } = await import("@/lib/rbac")
    vi.mocked(checkPermission).mockImplementation(async (perm: string) => (perm === "connection.view" ? Response.json({ error: "denied" }, { status: 403 }) as any : null))
    try {
      expect((await callRoute(POST, { body: coldBody })).status).toBe(403)
      expect(checkPermission).toHaveBeenCalledWith("connection.view", "connection", "src")
      expect(coldReach).not.toHaveBeenCalled()
    } finally {
      vi.mocked(checkPermission).mockImplementation(async () => null)
    }
  })
})
