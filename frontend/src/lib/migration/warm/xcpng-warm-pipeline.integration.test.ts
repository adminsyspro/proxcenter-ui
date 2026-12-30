import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

/**
 * Integration harness for runXcpngWarmMigration.
 *
 * Drives the real XCP-ng warm pipeline end to end, together with the modules it
 * composes (apply, target-provision, power-off, finish, job-control, convergence),
 * with every external dependency replaced: XAPI calls are scripted, the NBD
 * reader lifecycle is recorded, SSH commands are answered by a router keyed on
 * the command shape, the PVE API and the job row are fakes.
 *
 * Everything runs under fake timers: the manual hold sleeps a minute between
 * passes, the power-off wait polls every 5 s and restates itself every minute,
 * so real timers would cost minutes. The block apply also moves the fake clock
 * forward (applyWallMs) so a delta pass has a wall time and the convergence
 * projection can exceed the budget, which is what a second delta pass needs.
 */

vi.mock("@/lib/ssh/exec", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/ssh/exec")>()
  return { ...actual, executeSSH: vi.fn() } // keep the real shellEscape
})
vi.mock("@/lib/proxmox/client", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/proxmox/client")>()
  return { ...actual, pveFetch: vi.fn() }
})
vi.mock("@/lib/connections/getConnection", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/connections/getConnection")>()
  return { ...actual, getConnectionById: vi.fn() }
})
vi.mock("@/lib/tenant", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/tenant")>()
  return { ...actual, getTenantPrisma: vi.fn() }
})
vi.mock("@/lib/crypto/secret", () => ({ decryptSecret: vi.fn(() => "root:secret"), encryptSecret: vi.fn() }))
vi.mock("../pve-tasks", () => ({ getNodeSshEndpointForMigration: vi.fn(), waitForPveTask: vi.fn() }))
vi.mock("../pvesm-alloc", async importOriginal => {
  const actual = await importOriginal<typeof import("../pvesm-alloc")>()
  // nextFreeDiskName, volumesToFree, volumesToKeep and PVESM_FREE_TIMEOUT_MS stay real.
  return { ...actual, allocateAndMapBlockVolume: vi.fn() }
})
vi.mock("../pve-vm-config", () => ({ pveSetVmConfig: vi.fn(), destroyPveVm: vi.fn() }))
vi.mock("../qcow2-convert", () => ({ convertDisksToQcow2: vi.fn() }))
vi.mock("../job-heartbeat", () => ({ startJobHeartbeat: vi.fn() }))
vi.mock("./xcpng-node-preflight", () => ({ checkNbdNodePreflight: vi.fn() }))
vi.mock("./xapi-reader", () => ({ startXapiReader: vi.fn(), stopXapiReader: vi.fn(), readAllocatedExtents: vi.fn() }))
vi.mock("./copy-rate-governor", () => ({ openCopyRateGovernor: vi.fn(async () => null) }))
vi.mock("./checksum-detector", () => ({ detectChangedExtentsByChecksum: vi.fn(), scanBlockChecksums: vi.fn() }))
vi.mock("./session-keepalive", () => ({ startSessionKeepAlive: vi.fn() }))
// The slot a waiting job gives back and reclaims lives in Postgres and has its
// own tests (hold-slot.test.ts); here the hold only has to sleep its interval
// and wake on the operator's cutover, one minute as without any setting.
vi.mock("./hold-slot", async () => {
  const control = await import("./job-control")
  return {
    holdBetweenPasses: async (jobId: string, interval: number | (() => Promise<number>)) => {
      const intervalSec = typeof interval === "number" ? interval : await interval()
      if (control.isTestRequested(jobId)) { control.clearWarmTest(jobId); return "test" }
      return (await control.sleepUnlessCutover(jobId, intervalSec * 1000)) ? "pass" : "cutover"
    },
  }
})
// The test itself has its own tests (migration-test.test.ts): here only what the pipeline hands it.
vi.mock("./migration-test", () => ({ runMigrationTest: vi.fn(async () => {}) }))
vi.mock("./sync-interval-source", () => ({ resolveSyncIntervalSec: vi.fn(async (own?: number) => own ?? 60) }))
vi.mock("@/lib/xcpng/xapi-client", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/xcpng/xapi-client")>()
  // CBT_CAPABLE_SR_TYPES and XapiError stay real.
  return {
    ...actual,
    xapiLogin: vi.fn(), xapiLogout: vi.fn(), xapiKeepAlive: vi.fn(), xapiGetVmConfig: vi.fn(), xapiVmRefByUuid: vi.fn(),
    xapiNbdEnabled: vi.fn(), xapiManagementNetworkUuid: vi.fn(), xapiEnableCbt: vi.fn(), xapiDisableCbt: vi.fn(),
    xapiSnapshotVm: vi.fn(), xapiGetNbdInfo: vi.fn(), xapiListChangedBlocks: vi.fn(), xapiDestroySnapshot: vi.fn(),
    xapiFindSnapshotsByPrefix: vi.fn(), xapiCleanShutdown: vi.fn(), xapiHardShutdown: vi.fn(), xapiPowerState: vi.fn(),
    xapiPoolInfo: vi.fn(),
  }
})

import { executeSSH, type SSHExecOpts } from "@/lib/ssh/exec"
import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { getTenantPrisma } from "@/lib/tenant"
import { decryptSecret } from "@/lib/crypto/secret"
import { getNodeSshEndpointForMigration, waitForPveTask } from "../pve-tasks"
import { allocateAndMapBlockVolume, type AllocatedVolume, type AllocateAndMapArgs } from "../pvesm-alloc"
import { destroyPveVm, pveSetVmConfig } from "../pve-vm-config"
import { convertDisksToQcow2 } from "../qcow2-convert"
import { startJobHeartbeat } from "../job-heartbeat"
import { checkNbdNodePreflight } from "./xcpng-node-preflight"
import { startXapiReader, stopXapiReader, readAllocatedExtents } from "./xapi-reader"
import { detectChangedExtentsByChecksum, scanBlockChecksums } from "./checksum-detector"
import { startSessionKeepAlive } from "./session-keepalive"
import {
  xapiLogin, xapiLogout, xapiKeepAlive, xapiGetVmConfig, xapiVmRefByUuid, xapiNbdEnabled, xapiManagementNetworkUuid, xapiPoolInfo,
  xapiEnableCbt, xapiDisableCbt, xapiSnapshotVm, xapiGetNbdInfo, xapiListChangedBlocks, xapiDestroySnapshot,
  xapiFindSnapshotsByPrefix, xapiCleanShutdown, xapiHardShutdown, xapiPowerState, XapiError, type XapiSnapshot,
} from "@/lib/xcpng/xapi-client"
import type { XoVmConfig } from "@/lib/xcpng/client"
import type { Extent } from "./extents"
import type { WarmMigrationConfig } from "./types"
import { requestWarmCutover, requestWarmForcePowerOff, requestWarmTest, cancelWarmMigrationJob, requestCancelRemovesTarget, acquireVmLock, releaseVmLock } from "./job-control"
import { runXcpngWarmMigration, XCPNG_SNAPSHOT_PREFIX } from "./xcpng-warm-pipeline"
import { runMigrationTest } from "./migration-test"
import { openCopyRateGovernor } from "./copy-rate-governor"
import { COPY_STOPPED } from "./cancel-watch"
import { NODE_BOOT_CMD } from "./node-boot"

// ── Fixtures ──

const GiB = 1024 ** 3
const KiB = 1024
const DISK_BYTES = 15 * GiB
const PVE_CONN = { id: "conn-pve", baseUrl: "https://pve.test:8006", apiToken: "root@pam!t=x", insecureDev: true }
const NBD_INFO = {
  address: "10.0.0.9", port: 10809, exportname: "/x?session_id=OpaqueRef:s",
  cert: "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----", subject: "host",
}
/** Two changed blocks far enough apart that the applier keeps two dd lines. */
const SMALL_DELTA: Extent[] = [{ offset: 0, length: 64 * KiB }, { offset: 4 * 1024 * KiB, length: 64 * KiB }]

function makeVmConfig(srType = "ext"): XoVmConfig {
  return {
    uuid: "vm-uuid-1", name: "Debian13", powerState: "Running", numCPU: 1, memoryMB: 1024, firmware: "bios",
    virtualizationMode: "hvm", guestOS: "", tags: [], snapshotCount: 0, networks: [],
    disks: [{ vdiUuid: "vdi-uuid-0", vdiRef: "OpaqueRef:vdi0", srType, label: "disk", sizeBytes: DISK_BYTES, position: 0, srUuid: "sr-1" }],
  }
}

function makeConfig(overrides: Partial<WarmMigrationConfig> = {}): WarmMigrationConfig {
  return {
    sourceConnectionId: "conn-xcp",
    sourceVmId: "vm-uuid-1",
    targetConnectionId: "conn-pve",
    targetNode: "pve1",
    targetStorage: "DatastoreVM",
    networkBridge: "vmbr0",
    startAfterMigration: false,
    downtimeBudgetSec: 300,
    maxPasses: 3,
    ...overrides,
  }
}

// ── Scenario knobs (reset in beforeEach) ──

let vmConfig: XoVmConfig
let connRow: Record<string, any>
let storageType: string
/** Answers for xapiListChangedBlocks, one per call; an Error entry rejects. Empty queue = no change. */
let changedBlocks: Array<Extent[] | Error>
let guestHalted: boolean
let shutdownRefused: boolean
let applyFails: boolean
/** Block applies whose read of the source fails after 2 GiB, a network cut (roadmap#315). */
let readCuts: number
/** Fake wall time one block-apply script takes (moves the fake clock). */
let applyWallMs: number
/** Reader tag substring whose startXapiReader must fail (e.g. "vrfy"). */
let readerFailsFor: string | null
/** Ceph target: the allocation reports a mapped /dev/rbdN device that cleanup must unmap. */
let rbdMapped: boolean
/** UEFI shell: `qm create` already owns vm-<vmid>-disk-0 as efidisk0, data disks must number after it. */
let shellEfidisk: boolean
/** Free bytes of /var/tmp on the node, in order: one per question, the last one kept. Null: the node does not say. */
let varTmpFree: number[] | null
/** The node can convert the guest (#1000): virt-v2v-in-place succeeds and the interface pinning reports this. */
let conversion: { netpin: string } | null
let snapCounter: number
let readerCounter: number
let destroyed: string[]
let sshCommands: string[]
let pveCalls: Array<{ path: string; method: string; body?: Record<string, string> }>
/** Hooks the fake job row fires so a scenario can react to the run without a real timer race. */
let hooks: { onLog?: (msg: string) => void; onUpdate?: (data: Record<string, any>) => void }

function ok(output = "") {
  return { success: true as const, output }
}

// ── SSH command router ──

const BOOT_ID = "0f3c1a52-6d1e-4b7a-9c55-1f2e3d4c5b6a"
let nodeBootId = BOOT_ID

async function sshRouter(_connId: string, _host: string, command: string, _timeoutMs?: number, opts?: SSHExecOpts) {
  sshCommands.push(command)
  if (command === NODE_BOOT_CMD) return ok(`${nodeBootId}\n`)
  if (command.includes("dd if=")) {
    // A block-apply script from buildApplyScripts (one dd per merged extent).
    if (applyFails) return { success: false as const, error: "dd: error writing '/dev/zvol/DatastoreVM/vm-900-disk-0': Input/output error" }
    if (readCuts > 0) {
      readCuts--
      opts?.onData?.("2147483648 bytes (2.1 GB, 2.0 GiB) copied, 20 s, 107 MB/s\r")
      return { success: false as const, error: "dd: error reading '/dev/nbd0': Input/output error" }
    }
    // Two dd progress lines: the first flushes a live progress write, the second
    // lands inside the throttle window and is dropped.
    opts?.onData?.("1073741824 bytes (1.1 GB, 1.0 GiB) copied, 10 s, 107 MB/s\r")
    opts?.onData?.("2147483648 bytes (2.1 GB, 2.0 GiB) copied, 20 s, 107 MB/s\r")
    vi.setSystemTime(Date.now() + applyWallMs)
    return ok("")
  }
  if (command.startsWith('p="[d]d if=')) return ok(`${COPY_STOPPED}\n`)
  if (command.startsWith("sz=$(blockdev --getsize64")) {
    // Thick zero script (plain LVM): the array refuses the offload, zeros stream.
    opts?.onData?.("blkdiscard-refused: Operation not supported\n")
    opts?.onData?.("1073741824 bytes (1.1 GB, 1.0 GiB) copied, 5 s, 214 MB/s\r")
    opts?.onData?.("2147483648 bytes (2.1 GB, 2.0 GiB) copied, 10 s, 214 MB/s\r")
    return ok("")
  }
  // Xen PV driver neutralization of a Windows boot disk (xen-pv-drivers.ts)
  if (command.includes("virt-win-reg --merge")) return ok("XENPV-MERGED\n")
  if (command.includes("virt-win-reg --format=")) {
    return ok([
      String.raw`[HKEY_LOCAL_MACHINE\SYSTEM\ControlSet001\Control\Class\{4d36e97d-e325-11ce-bfc1-08002be10318}]`,
      '"UpperFilters"=hex(7):58,00,45,00,4e,00,46,00,49,00,4c,00,54,00,00,00,00,00',
      String.raw`[HKEY_LOCAL_MACHINE\SYSTEM\ControlSet001\Services\xenbus]`,
      "XENPV-EXIT=0",
    ].join("\n"))
  }
  if (varTmpFree && command.startsWith("for d in /var/tmp /tmp")) {
    const free = varTmpFree.length > 1 ? varTmpFree.shift()! : varTmpFree[0]
    return ok(`v2v-space=/var/tmp,${free},/\nv2v-space=/tmp,${GiB},/tmp\n`)
  }
  if (conversion) {
    if (command.startsWith("test -x /usr/bin/virt-v2v-in-place")) return ok("v2v-in-place\n")
    if (command.startsWith("nohup bash")) return ok("4242\n")
    if (command.startsWith("cat ") && command.includes("/commit-exit")) return ok("ok\n")
    if (command.startsWith("cat ") && command.includes("/exit")) return ok("0\n")
    if (command.startsWith("cat ") && command.includes("v2v.log")) {
      return ok([
        JSON.stringify({ type: "message", message: "Converting Debian GNU/Linux 13 (trixie) (debian13) to run on KVM" }),
        JSON.stringify({ type: "info", message: "This guest has virtio drivers installed." }),
      ].join("\n"))
    }
    if (command.startsWith("cat ") && command.includes("netpin.txt")) return ok(conversion.netpin)
  }
  // blkdiscard, pvesm free, rbd unmap: plain success
  return ok("")
}

// ── PVE API router ──

async function pveRouter(_conn: unknown, path: string, init?: { method?: string; body?: URLSearchParams }) {
  pveCalls.push({ path, method: init?.method ?? "GET", body: init?.body ? Object.fromEntries(init.body) : undefined })
  if (path.startsWith("/storage/")) return { type: storageType }
  if (path === "/cluster/nextid") return "900"
  if (/^\/nodes\/[^/]+\/qemu$/.test(path) && init?.method === "POST") return "UPID:pve1:0000ABCD:qmcreate:900:root@pam:"
  if (/\/qemu\/(\d+)\/config$/.test(path) && shellEfidisk) {
    const vmid = /\/qemu\/(\d+)\/config$/.exec(path)![1]
    return { efidisk0: `DatastoreVM:vm-${vmid}-disk-0,efitype=4m,pre-enrolled-keys=1,size=528K` }
  }
  return {}
}

// ── Job row fake ──

function makeFakePrisma() {
  const row: Record<string, any> = { status: "pending", currentStep: null, logs: [] as any[], progress: 0 }
  /** Distinct statuses in write order (consecutive repeats collapsed). */
  const statusHistory: string[] = []
  /** Every (status, currentStep, progress) triple written through updateJob. */
  const updates: Array<{ status?: string; currentStep?: string; progress?: number }> = []
  const update = vi.fn(async ({ data }: any) => {
    if (data.status !== undefined) {
      if (statusHistory[statusHistory.length - 1] !== data.status) statusHistory.push(data.status)
      updates.push({ status: data.status, currentStep: data.currentStep, progress: data.progress })
    }
    Object.assign(row, data)
    if (Array.isArray(data.logs) && data.logs.length) hooks.onLog?.(data.logs[data.logs.length - 1].msg)
    hooks.onUpdate?.(data)
    return row
  })
  // Same guard as production: a throttled live flush never touches a terminal row.
  // updateJob writes a step of a run still working through updateMany too,
  // guarded against a row cancelled meanwhile: those go through the recorder.
  const updateMany = vi.fn(async ({ where, data }: any) => {
    if (where?.status?.notIn?.includes(row.status)) return { count: 0 }
    if (where?.status?.not !== undefined) {
      if (where.status.not === row.status) return { count: 0 }
      await update({ data })
      return { count: 1 }
    }
    Object.assign(row, data)
    return { count: 1 }
  })
  return {
    row, statusHistory, updates,
    migrationJob: { findUnique: vi.fn(async () => ({ ...row })), update, updateMany },
    connection: { findUnique: vi.fn(async () => connRow) },
  }
}

let prisma: ReturnType<typeof makeFakePrisma>

const messages = () => (prisma.row.logs as Array<{ msg: string }>).map(l => l.msg)
const hasLog = (needle: string) => messages().some(m => m.includes(needle))
const logIndex = (needle: string) => messages().findIndex(m => m.includes(needle))
/** Reader tags in start order, from the socket names the pipeline chose. */
const readerTags = (jobId: string) =>
  vi.mocked(startXapiReader).mock.calls.map(c => c[2].sock.replace(`/tmp/proxcenter-xapi-${jobId}-`, "").replace(/\.sock$/, ""))
const createdSnapshots = () => vi.mocked(xapiSnapshotVm).mock.results.length

/**
 * Run the pipeline to completion under fake timers. Resolves with the error the
 * run threw (null on success) so failure scenarios can inspect it.
 */
async function runToEnd(jobId: string, config: WarmMigrationConfig): Promise<Error | null> {
  let settled = false
  let outcome: Error | null = null
  const run = runXcpngWarmMigration(jobId, config, "tenant-test").then(
    () => { settled = true },
    (e: Error) => { settled = true; outcome = e },
  )
  for (let i = 0; i < 3000 && !settled; i++) {
    await vi.advanceTimersByTimeAsync(1000)
  }
  if (!settled) throw new Error("pipeline did not settle within the fake-time budget")
  await run
  return outcome
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vmConfig = makeVmConfig()
  connRow = { id: "conn-xcp", type: "xcpng", subType: "xapi", baseUrl: "https://xcp.test", apiTokenEnc: "enc", insecureTLS: true }
  storageType = "zfspool"
  changedBlocks = []
  guestHalted = false
  shutdownRefused = false
  applyFails = false
  readCuts = 0
  applyWallMs = 400_000
  readerFailsFor = null
  rbdMapped = false
  shellEfidisk = false
  conversion = null
  varTmpFree = null
  snapCounter = 0
  readerCounter = 0
  destroyed = []
  sshCommands = []
  pveCalls = []
  hooks = {}
  prisma = makeFakePrisma()

  vi.mocked(getTenantPrisma).mockImplementation(() => prisma as any)
  vi.mocked(decryptSecret).mockReturnValue("root:secret")
  vi.mocked(getConnectionById).mockResolvedValue(PVE_CONN as any)
  vi.mocked(getNodeSshEndpointForMigration).mockResolvedValue({ host: "10.0.0.5", port: 2202, source: "override" })
  vi.mocked(waitForPveTask).mockResolvedValue(undefined)
  vi.mocked(startJobHeartbeat).mockReturnValue(() => {})
  vi.mocked(startSessionKeepAlive).mockReturnValue(() => {})
  vi.mocked(pveSetVmConfig).mockResolvedValue(undefined)
  vi.mocked(convertDisksToQcow2).mockImplementation(async args => {
    if (!args.enabled) return
    await args.setPhase(95)
    await args.log("qcow2 conversion complete: 1 disk(s) now support Proxmox snapshots.", "success")
  })
  vi.mocked(checkNbdNodePreflight).mockResolvedValue({ ok: true, missing: [] })
  vi.mocked(executeSSH).mockImplementation(sshRouter as any)
  nodeBootId = BOOT_ID
  vi.mocked(pveFetch).mockImplementation(pveRouter as any)

  // The real allocation registers a slot in the pipeline's cleanup array before
  // `pvesm alloc` runs; volumesToFree/volumesToKeep (kept real) read that array.
  vi.mocked(allocateAndMapBlockVolume).mockImplementation(async (args: AllocateAndMapArgs) => {
    const slot: AllocatedVolume = {
      volumeId: `${args.targetStorage}:${args.volName}`,
      devicePath: rbdMapped ? "/dev/rbd0" : `/dev/zvol/${args.targetStorage}/${args.volName}`,
      rbdMapped,
    }
    args.allocatedVolumes?.push(slot)
    return slot
  })

  vi.mocked(startXapiReader).mockImplementation(async (_c, _ip, t) => {
    if (readerFailsFor && t.sock.includes(readerFailsFor)) throw new Error("nbd-client failed to attach a free NBD device")
    const n = ++readerCounter
    return { nbdDev: `/dev/nbd${n}`, sock: t.sock, logFile: `${t.sock}.log`, caDir: `${t.sock}.ca` }
  })
  vi.mocked(stopXapiReader).mockResolvedValue(undefined)
  vi.mocked(readAllocatedExtents).mockResolvedValue([{ offset: 0, length: DISK_BYTES }])
  vi.mocked(detectChangedExtentsByChecksum).mockImplementation(async (_c, _ip, _src, _dst, _bs, _len, opts) => {
    opts?.onProgress?.(1, 120)  // first report flushes a live scan-progress write
    opts?.onProgress?.(2, 120)  // second one lands inside the throttle window
    return [{ offset: 0, length: 256 * 1024 * KiB }]
  })
  vi.mocked(scanBlockChecksums).mockResolvedValue(["abc"])

  vi.mocked(xapiLogin).mockImplementation(async (baseUrl, _u, _p, insecureTLS) => ({ baseUrl, insecureTLS, ref: "OpaqueRef:s" }))
  vi.mocked(xapiLogout).mockResolvedValue(undefined)
  vi.mocked(xapiKeepAlive).mockResolvedValue(undefined)
  vi.mocked(xapiVmRefByUuid).mockResolvedValue("OpaqueRef:vm")
  vi.mocked(xapiGetVmConfig).mockImplementation(async () => vmConfig)
  vi.mocked(xapiNbdEnabled).mockResolvedValue(true)
  vi.mocked(xapiPoolInfo).mockResolvedValue({ brand: "XCP-ng", version: "8.3.0", cbtRestricted: false })
  vi.mocked(xapiManagementNetworkUuid).mockResolvedValue("net-uuid-1")
  vi.mocked(xapiEnableCbt).mockResolvedValue(true) // CBT was off: this job switched it on
  vi.mocked(xapiDisableCbt).mockResolvedValue(undefined)
  vi.mocked(xapiGetNbdInfo).mockResolvedValue(NBD_INFO)
  vi.mocked(xapiFindSnapshotsByPrefix).mockResolvedValue([])
  vi.mocked(xapiSnapshotVm).mockImplementation(async (_s, _vmRef, nameLabel) => {
    const n = ++snapCounter
    const snap: XapiSnapshot = {
      ref: `OpaqueRef:snap${n}`, uuid: `snap-uuid-${n}`, nameLabel,
      disks: vmConfig.disks.map(d => ({
        position: d.position, vdiRef: `OpaqueRef:snapvdi${n}-${d.position}`, vdiUuid: `snapvdi-uuid-${n}-${d.position}`,
        snapshotOfRef: d.vdiRef!, sizeBytes: d.sizeBytes,
      })),
    }
    return snap
  })
  vi.mocked(xapiDestroySnapshot).mockImplementation(async (_s, ref) => { destroyed.push(ref) })
  vi.mocked(xapiListChangedBlocks).mockImplementation(async () => {
    const next = changedBlocks.shift() ?? []
    if (next instanceof Error) throw next
    return next
  })
  vi.mocked(xapiPowerState).mockImplementation(async () => (guestHalted ? "Halted" : "Running"))
  vi.mocked(xapiCleanShutdown).mockImplementation(async () => {
    if (shutdownRefused) throw new Error("VM_FAILED_SHUTDOWN_ACKNOWLEDGMENT")
    guestHalted = true
  })
  vi.mocked(xapiHardShutdown).mockImplementation(async () => { guestHalted = true })
})

afterEach(() => {
  vi.useRealTimers()
})

describe("runXcpngWarmMigration CBT path", () => {
  it("converges in two delta passes and cuts over on its own", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-auto"
    // Delta 1 carries data and takes 400 s of fake wall time (projection 450 s,
    // over the 300 s budget); delta 2 is empty, so the projection drops to the
    // 50 s floor and decideNextPass cuts over. The cutover pass reads [] too.
    changedBlocks = [SMALL_DELTA, []]

    const err = await runToEnd(jobId, makeConfig({ startAfterMigration: true, convertDisksToQcow2: true }))

    expect(err).toBeNull()
    expect(prisma.statusHistory).toEqual(["planning", "enabling_cbt", "preparing_disks", "full_copy", "delta_sync", "cutover", "verify", "converting_disks", "completed"])
    expect(prisma.row.status).toBe("completed")
    expect(prisma.row.progress).toBe(100)
    expect(prisma.row.completedAt).toBeInstanceOf(Date)
    expect(prisma.row.sourceVmName).toBe("Debian13")
    expect(prisma.row.targetVmid).toBe(900)
    // The finished row carries what the whole run moved, not the last (empty)
    // pass: the full copy plus delta 1. totalBytes is the disk, as on a cold run.
    expect(prisma.row.totalBytes).toBe(BigInt(DISK_BYTES))
    expect(prisma.row.bytesTransferred).toBe(BigInt(DISK_BYTES + SMALL_DELTA.reduce((s, e) => s + e.length, 0)))

    // Every target-node command and reader ran on the node's own SSH address and port.
    const node = { host: "10.0.0.5", port: 2202, source: "override" }
    expect(vi.mocked(executeSSH).mock.calls.length).toBeGreaterThan(0)
    expect(vi.mocked(executeSSH).mock.calls.every(c => JSON.stringify(c[1]) === JSON.stringify(node))).toBe(true)
    expect(vi.mocked(startXapiReader).mock.calls.every(c => JSON.stringify(c[1]) === JSON.stringify(node))).toBe(true)

    // planning gathered everything before touching the pool
    expect(xapiLogin).toHaveBeenCalledWith("https://xcp.test", "root", "secret", true)
    expect(xapiEnableCbt).toHaveBeenCalledTimes(1)
    expect(xapiEnableCbt).toHaveBeenCalledWith(expect.objectContaining({ ref: "OpaqueRef:s" }), "OpaqueRef:vdi0")
    const create = pveCalls.find(c => c.path === "/nodes/pve1/qemu" && c.method === "POST")
    expect(create?.body).toEqual(expect.objectContaining({ vmid: "900", name: "Debian13", bios: "seabios", net0: "virtio,bridge=vmbr0", serial0: "socket" }))
    expect(waitForPveTask).toHaveBeenCalledWith(expect.objectContaining({ id: "conn-pve" }), "pve1", "UPID:pve1:0000ABCD:qmcreate:900:root@pam:")
    // thin storage: a cheap discard, never the thick zero script
    expect(sshCommands.some(c => c.startsWith("blkdiscard '/dev/zvol/DatastoreVM/vm-900-disk-0'"))).toBe(true)
    expect(sshCommands.some(c => c.includes("blockdev --getsize64"))).toBe(false)
    expect(hasLog("Disk 1: target DatastoreVM:vm-900-disk-0")).toBe(true)

    // four snapshots (full, delta-1, delta-2, cutover): each pass drops the previous one, the cutover drops its own
    expect(createdSnapshots()).toBe(4)
    expect(vi.mocked(xapiSnapshotVm).mock.calls.map(c => c[2])).toEqual([
      `${XCPNG_SNAPSHOT_PREFIX}-full`, `${XCPNG_SNAPSHOT_PREFIX}-delta-1`, `${XCPNG_SNAPSHOT_PREFIX}-delta-2`, `${XCPNG_SNAPSHOT_PREFIX}-cutover`,
    ])
    expect(destroyed).toEqual(["OpaqueRef:snap1", "OpaqueRef:snap2", "OpaqueRef:snap3", "OpaqueRef:snap4"])
    // what an earlier run left is looked for before the first snapshot and once more at the end (roadmap#315)
    expect(xapiFindSnapshotsByPrefix).toHaveBeenCalledTimes(2)
    // the delta was asked between consecutive snapshots of the same VDI
    expect(xapiListChangedBlocks).toHaveBeenNthCalledWith(1, expect.anything(), "OpaqueRef:snapvdi1-0", "OpaqueRef:snapvdi2-0", DISK_BYTES)
    expect(xapiListChangedBlocks).toHaveBeenCalledTimes(3)

    // reader lifetime rule: the full pass needs one for the allocated map, the
    // non-empty delta opens one at apply time, the empty delta and the empty
    // cutover pass never start one, verify opens its own
    expect(readerTags(jobId)).toEqual(["full-0", "delta-1-0", "vrfy-0"])
    expect(stopXapiReader).toHaveBeenCalledTimes(3)
    expect(readAllocatedExtents).toHaveBeenCalledTimes(1)
    // the apply streamed dd progress into the job (live write + throttled log line)
    expect(messages().some(m => /^Disk 1: copying [\d.]+ GB at \d+ MB\/s$/.test(m))).toBe(true)
    expect(prisma.migrationJob.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "full_copy", bytesTransferred: expect.any(BigInt) }),
    }))
    expect(hasLog("Full copy done: 15.00 GB")).toBe(true)
    expect(hasLog("Delta pass 1: 0.1 MB")).toBe(true)
    expect(hasLog("Delta pass 2: 0.0 MB")).toBe(true)
    // 50 s of shutdown, boot and transfer, plus the guest conversion (#1000), on by default
    expect(prisma.row.projectedDowntimeSec).toBe(150)

    // cutover: confirmed power off, final delta, CBT switched back off
    expect(xapiCleanShutdown).toHaveBeenCalledTimes(1)
    expect(xapiHardShutdown).not.toHaveBeenCalled()
    expect(prisma.updates.some(u => u.status === "cutover" && u.currentStep === "awaiting_power_off")).toBe(true)
    expect(hasLog("Source powered off (confirmed): applying final delta")).toBe(true)
    expect(xapiDisableCbt).toHaveBeenCalledWith(expect.anything(), "OpaqueRef:vdi0")

    // verify then attach + boot
    expect(hasLog("Verify: disk 1 sampled block matches")).toBe(true)
    expect(pveSetVmConfig).toHaveBeenCalledTimes(1)
    const attach = vi.mocked(pveSetVmConfig).mock.calls[0]
    expect(attach[1]).toBe("pve1")
    expect(attach[2]).toBe(900)
    expect(attach[3].get("scsi0")).toBe("DatastoreVM:vm-900-disk-0,discard=on,iothread=1")
    expect(attach[3].get("boot")).toBe("order=scsi0")
    expect(pveCalls.some(c => c.path === "/nodes/pve1/qemu/900/status/start" && c.method === "POST")).toBe(true)
    expect(hasLog("Target VM started")).toBe(true)
    expect(convertDisksToQcow2).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, vmid: 900, targetStorage: "DatastoreVM" }))
    expect(hasLog("qcow2 conversion complete")).toBe(true)
    expect(hasLog("Warm migration complete")).toBe(true)

    // nothing freed, nothing kept-with-a-warning, session closed in finally
    expect(sshCommands.some(c => c.startsWith("pvesm free"))).toBe(false)
    expect(hasLog("Kept target volume")).toBe(false)
    expect(xapiLogout).toHaveBeenCalledTimes(1)
  })

  it("converts the guest at cutover, pins its netfront NIC and attaches it on VirtIO (#1000)", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-convert"
    vmConfig = {
      ...makeVmConfig(), firmware: "uefi",
      networks: [{ device: "1", mac: "aa:bb:cc:dd:ee:02", network: "n2" }, { device: "0", mac: "aa:bb:cc:dd:ee:01", network: "n1" }],
    }
    shellEfidisk = true
    conversion = { netpin: "pinned eth0 aa:bb:cc:dd:ee:01\npinned eth1 aa:bb:cc:dd:ee:02\n" }

    const err = await runToEnd(jobId, makeConfig())

    expect(err).toBeNull()
    // every VIF keeps its MAC, in device order
    const create = pveCalls.find(c => c.path === "/nodes/pve1/qemu" && c.method === "POST")
    expect(create?.body).toEqual(expect.objectContaining({
      net0: "virtio,bridge=vmbr0,macaddr=aa:bb:cc:dd:ee:01", net1: "virtio,bridge=vmbr0,macaddr=aa:bb:cc:dd:ee:02",
    }))
    // netfront names the VIFs eth<device>: that is what the guest gets pinned to
    const launch = sshCommands.find(c => c.startsWith("nohup bash"))!
    const netpin = Buffer.from(/([A-Za-z0-9+/=]{20,})\W+\| base64 -d > "\$D\/netpin\.sh"/.exec(launch)![1], "base64").toString()
    expect(netpin).toContain("NICS='aa:bb:cc:dd:ee:01 eth0 enX0\naa:bb:cc:dd:ee:02 eth1 enX1'")
    const commit = sshCommands.find(c => c.startsWith("nohup bash") && c.includes("qemu-img commit"))!
    expect(commit).toContain(`/var/tmp/proxcenter-convert-${jobId}`)
    expect(commit).toContain('qemu-img commit -q "$D/disk0.qcow2"')
    expect(hasLog("Guest converted in")).toBe(true)
    expect(hasLog("Guest network: eth0 (aa:bb:cc:dd:ee:01), eth1 (aa:bb:cc:dd:ee:02) keep the name they had on the source")).toBe(true)
    // said after the conversion it belongs to
    expect(messages().findIndex(m => m.startsWith("Guest network"))).toBeGreaterThan(messages().findIndex(m => m.startsWith("Guest converted")))
    // converted: a UEFI guest boots from SCSI, where it would stay on SATA otherwise
    const attach = vi.mocked(pveSetVmConfig).mock.calls[0]
    expect(attach[3].get("scsi0")).toBe("DatastoreVM:vm-900-disk-1,discard=on,iothread=1")
    expect(attach[3].get("boot")).toBe("order=scsi0")
    expect(attach[3].get("net0")).toBe("virtio,bridge=vmbr0,macaddr=aa:bb:cc:dd:ee:01")
    // the phases of the log, as on the VMware engine
    expect(prisma.row.logs.filter((l: any) => l.level === "step").map((l: any) => l.step)).toEqual(
      ["planning", "prepare", "full_copy", "delta", "cutover", "verify", "conversion", "finish"])
  })

  it("leaves the guest as copied when the operator turned the conversion off", { timeout: 20000 }, async () => {
    conversion = { netpin: "" }
    const err = await runToEnd("xcp-it-noconvert", makeConfig({ convertGuest: false }))

    expect(err).toBeNull()
    expect(sshCommands.some(c => c.startsWith("nohup bash"))).toBe(false)
    expect(hasLog("Guest conversion not requested for this cutover")).toBe(true)
    expect(prisma.row.projectedDowntimeSec).toBe(50)
  })

  // The copy is worthless once the node restarted: stopping the source for it
  // would only add an outage.
  it("leaves the source running when the node restarted during the hold", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-node-restart"
    changedBlocks = [SMALL_DELTA, [], []]
    hooks.onLog = msg => {
      if (msg.startsWith("Delta pass 1:")) { nodeBootId = BOOT_ID.replace("0f3c", "aaaa"); requestWarmCutover(jobId) }
    }

    const err = await runToEnd(jobId, makeConfig({ cutoverMode: "manual" }))

    expect(err?.message).toContain("The Proxmox node restarted during the migration")
    expect(xapiCleanShutdown).not.toHaveBeenCalled()
    expect(xapiHardShutdown).not.toHaveBeenCalled()
  })

  it("attaches nothing when the node restarted after the last copy pass", { timeout: 20000 }, async () => {
    hooks.onLog = msg => { if (msg.startsWith("Guest conversion not requested")) nodeBootId = BOOT_ID.replace("0f3c", "aaaa") }
    const err = await runToEnd("xcp-it-node-restart-late", makeConfig({ convertGuest: false }))
    expect(err?.message).toContain("The Proxmox node restarted during the migration")
    expect(hasLog("Warm migration complete")).toBe(false)
  })

  it("holds in manual mode until the operator requests the cutover", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-manual"
    changedBlocks = [SMALL_DELTA, [], []]
    readerFailsFor = "vrfy" // the sampled verify must degrade to a warning, never fail the run
    // Operator double: 90 s after the first delta pass reports, i.e. during the
    // hold that follows the SECOND pass (the hold between passes is a minute).
    let armed = false
    hooks.onLog = msg => {
      if (!armed && msg.startsWith("Delta pass 1:")) { armed = true; setTimeout(() => requestWarmCutover(jobId), 90_000) }
    }

    const err = await runToEnd(jobId, makeConfig({ cutoverMode: "manual" }))

    expect(err).toBeNull()
    expect(prisma.row.status).toBe("completed")
    expect(hasLog("Manual cutover: replication will keep running")).toBe(true)
    // two hold passes ran (delta_1, delta_2) before the operator's request broke the loop
    expect(hasLog("Delta pass 1:")).toBe(true)
    expect(hasLog("Delta pass 2:")).toBe(true)
    expect(hasLog("Delta pass 3:")).toBe(false)
    expect(hasLog("Operator requested cutover: proceeding to final delta")).toBe(true)
    // manual mode never parks at the operator gate and never decides on a number
    expect(prisma.statusHistory).not.toContain("awaiting_cutover")
    // a manual hold pins the bar at 88-90 while it waits
    expect(prisma.updates.some(u => u.status === "delta_sync" && u.progress === 90)).toBe(true)
    // the verify reader refused to start: warning, not failure
    expect(hasLog("Verify (sampled) skipped on disk 1: nbd-client failed to attach")).toBe(true)
    // the copy is brought up to date while the source still runs, then the source stops
    expect(hasLog("Cutover: one more sync first, while the source VM still runs")).toBe(true)
    expect(logIndex("Catch-up sync:")).toBeLessThan(logIndex("Cutover: requesting clean guest shutdown"))
    expect(createdSnapshots()).toBe(5) // full, delta-1, delta-2, catch-up, cutover
    expect(destroyed).toHaveLength(5)
    expect(xapiLogout).toHaveBeenCalledTimes(1)
  })

  it("does not stop the source when the node has no room for the conversion, and cuts over on the next click", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-space"
    conversion = { netpin: "" }
    varTmpFree = [100 * 1024 * KiB, 100 * 1024 * KiB, 9 * GiB]
    let stillOn: boolean | undefined
    hooks.onLog = msg => {
      if (msg.startsWith("Delta pass 1:")) requestWarmCutover(jobId)
      if (msg.startsWith("Cutover not started:")) { stillOn = !guestHalted; setTimeout(() => requestWarmCutover(jobId), 90_000) }
    }

    const err = await runToEnd(jobId, makeConfig({ cutoverMode: "manual" }))

    expect(err).toBeNull()
    expect(stillOn).toBe(true)
    expect(hasLog("Cutover not started: /var/tmp on the target node has 100 MB free and the guest conversion needs 5.0 GB")).toBe(true)
    // the replication went on between the two clicks
    expect(logIndex("Delta pass 2:")).toBeGreaterThan(logIndex("Cutover not started"))
    expect(xapiCleanShutdown).toHaveBeenCalledTimes(1)
    expect(hasLog("Guest converted in")).toBe(true)
    expect(prisma.row.status).toBe("completed")
  })

  it("holds an automatic cutover until the node has room, then converts", { timeout: 20000 }, async () => {
    conversion = { netpin: "" }
    varTmpFree = [0, 0, 0, 9 * GiB]

    const err = await runToEnd("xcp-it-space-auto", makeConfig())

    expect(err).toBeNull()
    expect(messages().filter(m => m.startsWith("Cutover on hold:"))).toHaveLength(1)
    expect(logIndex("Cutover on hold:")).toBeLessThan(logIndex("Cutover: requesting clean guest shutdown"))
    expect(hasLog("Guest converted in")).toBe(true)
  })

  it("runs a test asked during the hold on the copied volumes, then syncs at once and cuts over on request", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-test"
    changedBlocks = [SMALL_DELTA, [], [], []]
    vmConfig = { ...makeVmConfig(), guestOS: "Microsoft Windows Server 2022 Standard" }
    let armed = false
    hooks.onLog = msg => {
      if (!armed && msg.startsWith("Delta pass 1:")) { armed = true; requestWarmTest(jobId); setTimeout(() => requestWarmCutover(jobId), 30_000) }
    }

    // The test prepares its boot overlay while it runs, as the real one does.
    vi.mocked(runMigrationTest).mockImplementationOnce(async t => { await t.prepareBoot?.("/mnt/x/images/901/vm-901-test-0.qcow2") })

    const err = await runToEnd(jobId, makeConfig({ cutoverMode: "manual", convertGuest: true }))

    expect(err).toBeNull()
    expect(runMigrationTest).toHaveBeenCalledTimes(1)
    const t = vi.mocked(runMigrationTest).mock.calls[0][0]
    expect(t).toMatchObject({ jobId, targetConnectionId: "conn-pve", node: "pve1" })
    expect(t.devices).toEqual(["/dev/zvol/DatastoreVM/vm-900-disk-0"])
    expect(t.conversion).toMatchObject({ name: "Debian13", firmware: "bios", isWindows: true, memoryMB: 1024 })
    expect(t.paramsFor(true).scsihw).toBe("virtio-scsi-single")
    // the Xen PV drivers of a Windows guest are disabled on the test's boot overlay, never on the copy
    expect(sshCommands.some(c => c.includes("virt-win-reg --format=qcow2 '/mnt/x/images/901/vm-901-test-0.qcow2'"))).toBe(true)
    expect(hasLog("Test: Xen PV drivers disabled")).toBe(true)
    // the pass after the test ran before the cutover
    expect(hasLog("Delta pass 2:")).toBe(true)
    expect(prisma.row.status).toBe("completed")
  })

  it("parks at the operator gate when the pass cap is reached over budget, then resumes on the request", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-gate"
    changedBlocks = [SMALL_DELTA, []]
    hooks.onUpdate = data => {
      if (data.status === "awaiting_cutover") setTimeout(() => requestWarmCutover(jobId), 7000)
    }
    // the pool refuses to drop the full snapshot after delta-1: a warning names it, the run goes on
    vi.mocked(xapiDestroySnapshot).mockRejectedValueOnce(new Error("VDI_IN_USE"))

    // one pass allowed, and that pass projects 450 s against a 300 s budget
    const err = await runToEnd(jobId, makeConfig({ maxPasses: 1 }))

    expect(err).toBeNull()
    expect(prisma.row.status).toBe("completed")
    expect(prisma.statusHistory).toEqual(["planning", "enabling_cbt", "preparing_disks", "full_copy", "delta_sync", "awaiting_cutover", "cutover", "verify", "completed"])
    expect(hasLog("Reached 1 delta passes; projected cutover downtime ~550s")).toBe(true)
    expect(hasLog("The source is changing faster than it converges.")).toBe(true)
    expect(hasLog("Operator requested cutover")).toBe(true)
    expect(createdSnapshots()).toBe(3) // full, delta-1, cutover
    expect(hasLog(`Warning: snapshot ${XCPNG_SNAPSHOT_PREFIX}-full (snap-uuid-1) was not removed (VDI_IN_USE); delete it on the XCP-ng pool`)).toBe(true)
    expect(destroyed).toEqual(["OpaqueRef:snap2", "OpaqueRef:snap3"])
    expect(prisma.row.status).toBe("completed")
  })

  it("falls back to the allocated map of a disk whose CBT chain is broken", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-cbtfail"
    // The operator asks for the cutover while the full copy is still running, so
    // the delta loop breaks at its first check and the catch-up sync, run while
    // the source is still up, is the first delta: its VDI.list_changed_blocks
    // fails the way XAPI does after a coalesce.
    changedBlocks = [new XapiError("VDI_NO_CBT_METADATA", ["OpaqueRef:snapvdi2-0"])]
    hooks.onLog = msg => { if (msg.startsWith("Full copy done")) requestWarmCutover(jobId) }

    const err = await runToEnd(jobId, makeConfig())

    expect(err).toBeNull()
    expect(prisma.row.status).toBe("completed")
    // no delta pass at all: the loop broke on the pending request before its first pass
    expect(prisma.statusHistory).toEqual(["planning", "enabling_cbt", "preparing_disks", "full_copy", "cutover", "verify", "completed"])
    expect(hasLog("Operator requested cutover: proceeding to final delta")).toBe(true)
    expect(hasLog('Disk 0 ("disk"): changed block list unavailable (VDI_NO_CBT_METADATA OpaqueRef:snapvdi2-0); copying every allocated block')).toBe(true)
    // allocated map read twice: the full pass, then the catch-up sync as fallback;
    // the cutover pass that follows finds nothing left to copy
    expect(readAllocatedExtents).toHaveBeenCalledTimes(2)
    expect(readerTags(jobId)).toEqual(["full-0", "catchup-0", "vrfy-0"])
    expect(destroyed).toEqual(["OpaqueRef:snap1", "OpaqueRef:snap2", "OpaqueRef:snap3"])
  })

  it("waits for a confirmed power off and honours the operator's forced power off", { timeout: 30000 }, async () => {
    const jobId = "xcp-it-forceoff"
    changedBlocks = [[]] // empty first delta: straight to cutover
    shutdownRefused = true
    // the host refuses the hard power off too; the guest is stopped from inside 15 s later
    vi.mocked(xapiHardShutdown).mockImplementation(async () => {
      setTimeout(() => { guestHalted = true }, 15_000)
      throw new Error("OPERATION_NOT_ALLOWED")
    })
    let armed = false
    hooks.onUpdate = data => {
      // 70 s into the wait: past the first 60 s "still waiting" heartbeat
      if (!armed && data.currentStep === "awaiting_power_off") { armed = true; setTimeout(() => requestWarmForcePowerOff(jobId), 70_000) }
    }

    // no budget and no pass cap in the config: the pipeline's defaults (300 s, 5 passes) apply
    const err = await runToEnd(jobId, makeConfig({ downtimeBudgetSec: undefined, maxPasses: undefined }))

    expect(err).toBeNull()
    expect(prisma.row.status).toBe("completed")
    expect(hasLog("Guest shutdown could not be initiated (VM_FAILED_SHUTDOWN_ACKNOWLEDGMENT)")).toBe(true)
    expect(hasLog("The guest refused the shutdown request. Waiting up to 30 min")).toBe(true)
    expect(hasLog("Still waiting for the source to power off; 29 min left")).toBe(true)
    expect(hasLog("Operator requested a hard power off of the source")).toBe(true)
    expect(xapiHardShutdown).toHaveBeenCalledTimes(1)
    expect(hasLog("Hard power off was refused by the source host (OPERATION_NOT_ALLOWED); still waiting for a powered-off state")).toBe(true)
    // polled while Running, then saw Halted after the hard power off
    expect(vi.mocked(xapiPowerState).mock.calls.length).toBeGreaterThan(10)
    expect(hasLog("Source powered off (confirmed): applying final delta")).toBe(true)
  })
})

describe("runXcpngWarmMigration copy rate cap", () => {
  it("caps the full and delta passes through a governor per reader, never the cutover pass nor the integrity check", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-rate"
    // delta 1 carries data, delta 2 is empty, then the cutover pass carries data too
    changedBlocks = [SMALL_DELTA, [], SMALL_DELTA]
    const events: string[] = []
    vi.mocked(openCopyRateGovernor).mockImplementation(async a => a.capped
      ? { initialMbps: 30, start: () => { events.push(`start ${a.sock}`) }, stop: async () => { events.push(`stop ${a.sock}`) } }
      : null)

    const err = await runToEnd(jobId, makeConfig())

    expect(err).toBeNull()
    const calls = vi.mocked(startXapiReader).mock.calls.map(c => [c[2].sock.replace(`/tmp/proxcenter-xapi-${jobId}-`, "").replace(/\.sock$/, ""), c[2].initialRateMbps ?? 0])
    const rateOf = (prefix: string) => calls.filter(([tag]) => String(tag).startsWith(prefix)).map(([, r]) => r)
    expect(rateOf("full-")).toEqual([30])
    expect(rateOf("delta-1-")).toEqual([30])
    expect(rateOf("cutover-")).toEqual([0])
    expect(rateOf("vrfy-").every(r => r === 0)).toBe(true)
    // every governor started was stopped
    const started = events.filter(e => e.startsWith("start ")).map(e => e.slice(6))
    expect(started.length).toBeGreaterThan(0)
    expect(events.filter(e => e.startsWith("stop ")).map(e => e.slice(5))).toEqual(started)
  })
})

describe("runXcpngWarmMigration XenServer sources (roadmap#60)", () => {
  it("disables the Xen PV drivers of a Windows boot disk before attaching it", { timeout: 20000 }, async () => {
    vmConfig = { ...makeVmConfig(), guestOS: "Microsoft Windows Server 2025 Standard" }

    const err = await runToEnd("xcp-it-xenpv", makeConfig({ convertGuest: false }))

    expect(err).toBeNull()
    const scan = vi.mocked(executeSSH).mock.calls.findIndex(c => String(c[2]).includes("virt-win-reg --format=raw '/dev/zvol/DatastoreVM/vm-900-disk-0'"))
    const merge = vi.mocked(executeSSH).mock.calls.findIndex(c => String(c[2]).includes("virt-win-reg --merge --format=raw '/dev/zvol/DatastoreVM/vm-900-disk-0'"))
    expect(scan).toBeGreaterThanOrEqual(0)
    expect(merge).toBeGreaterThan(scan)
    expect(vi.mocked(executeSSH).mock.invocationCallOrder[merge]).toBeLessThan(vi.mocked(pveSetVmConfig).mock.invocationCallOrder[0])
    expect(hasLog("Xen PV drivers disabled for the first boot off Xen (xenbus) and XENFILT removed from 1 device class filter list(s)")).toBe(true)
  })

  it("leaves a Linux guest's registry alone", { timeout: 20000 }, async () => {
    const err = await runToEnd("xcp-it-linux", makeConfig({ convertGuest: false }))

    expect(err).toBeNull()
    expect(sshCommands.some(c => c.includes("virt-win-reg"))).toBe(false)
  })

  it("refuses a warm migration from XenServer 7.1, which has neither CBT nor NBD", { timeout: 20000 }, async () => {
    vi.mocked(xapiPoolInfo).mockResolvedValue({ brand: "XenServer", version: "7.1.2", cbtRestricted: false })

    const err = await runToEnd("xcp-it-xs71", makeConfig())

    expect(err?.message).toContain("XenServer 7.1.2 has neither changed block tracking nor the NBD server")
    expect(err?.message).toContain("Use an offline migration")
    expect(xapiNbdEnabled).not.toHaveBeenCalled()
    expect(pveCalls.some(c => c.path === "/nodes/pve1/qemu" && c.method === "POST")).toBe(false)
  })

  it("takes the checksum path on a pool whose licence withholds CBT, and names the product", { timeout: 20000 }, async () => {
    vi.mocked(xapiPoolInfo).mockResolvedValue({ brand: "XenServer", version: "8.4.0", cbtRestricted: true })

    const err = await runToEnd("xcp-it-licence", makeConfig({ targetVmid: 777 }))

    expect(err).toBeNull()
    expect(hasLog("Source pool: XenServer 8.4.0")).toBe(true)
    expect(hasLog("CBT unavailable (the pool licence does not include changed block tracking")).toBe(true)
    expect(xapiEnableCbt).not.toHaveBeenCalled()
  })
})

describe("runXcpngWarmMigration checksum fallback", () => {
  it("shuts the source down before the copy when the SR cannot track changes", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-checksum"
    vmConfig = { ...makeVmConfig("zfs-vol"), firmware: "uefi" }
    shellEfidisk = true // OVMF shell: `qm create` made vm-777-disk-0 for the EFI vars
    // source and target first blocks differ: the sampled verify must warn, not fail
    vi.mocked(scanBlockChecksums).mockResolvedValueOnce(["abc"]).mockResolvedValueOnce(["def"])

    const err = await runToEnd(jobId, makeConfig({ targetVmid: 777 }))

    expect(err).toBeNull()
    expect(prisma.statusHistory).toEqual(["planning", "enabling_cbt", "preparing_disks", "full_copy", "verify", "completed"])
    // pinned VMID: no nextid lookup; UEFI shell gets its efidisk, the data disk numbers after it
    expect(pveCalls.some(c => c.path === "/cluster/nextid")).toBe(false)
    const create = pveCalls.find(c => c.path === "/nodes/pve1/qemu" && c.method === "POST")
    expect(create?.body).toEqual(expect.objectContaining({ vmid: "777", bios: "ovmf", efidisk0: "DatastoreVM:1,efitype=4m,pre-enrolled-keys=1" }))
    expect(allocateAndMapBlockVolume).toHaveBeenCalledWith(expect.objectContaining({ targetVmid: 777, volName: "vm-777-disk-1", sizeKB: DISK_BYTES / 1024 }))
    expect(hasLog('CBT unavailable (SR type "zfs-vol" of disk "disk" does not support changed block tracking); using checksum block-diff fallback')).toBe(true)
    expect(xapiEnableCbt).not.toHaveBeenCalled()
    expect(xapiDisableCbt).not.toHaveBeenCalled()
    expect(xapiListChangedBlocks).not.toHaveBeenCalled()
    // the guest is stopped BEFORE anything is copied, and the log says so
    expect(prisma.updates.some(u => u.status === "full_copy" && u.currentStep === "source_shutdown")).toBe(true)
    expect(prisma.updates.some(u => u.status === "full_copy" && u.currentStep === "awaiting_power_off")).toBe(true)
    expect(hasLog("Checksum fallback: requesting clean guest shutdown of the source BEFORE the copy")).toBe(true)
    const shutdownIdx = vi.mocked(xapiCleanShutdown).mock.invocationCallOrder[0]
    const detectIdx = vi.mocked(detectChangedExtentsByChecksum).mock.invocationCallOrder[0]
    expect(shutdownIdx).toBeLessThan(detectIdx)
    // one checksum snapshot, one reader, one block-diff pass, snapshot dropped in finally
    expect(vi.mocked(xapiSnapshotVm).mock.calls.map(c => c[2])).toEqual([`${XCPNG_SNAPSHOT_PREFIX}-checksum`])
    expect(readerTags(jobId)).toEqual(["checksum-0", "vrfy-0"])
    expect(detectChangedExtentsByChecksum).toHaveBeenCalledWith("conn-pve", { host: "10.0.0.5", port: 2202, source: "override" }, "/dev/nbd1", "/dev/zvol/DatastoreVM/vm-777-disk-1", 256 * 1024 * KiB, DISK_BYTES, expect.anything())
    expect(hasLog("Disk 1: scanning source and target block checksums (15.0 GB)")).toBe(true)
    // the scan progress callback drove a live write on the full_copy scale
    expect(prisma.migrationJob.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "full_copy", transferSpeed: null }),
    }))
    expect(sshCommands.filter(c => c.includes("dd if=")).length).toBe(1)
    expect(destroyed).toEqual(["OpaqueRef:snap1"])
    expect(hasLog("Verify: disk 1 first-block checksum differs")).toBe(true)
    expect(prisma.row.status).toBe("completed")
    // UEFI boot disk goes to sata0 (no boot-start VirtIO driver in an untouched guest)
    const attach = vi.mocked(pveSetVmConfig).mock.calls[0]
    expect(attach[2]).toBe(777)
    expect(attach[3].get("sata0")).toBe("DatastoreVM:vm-777-disk-1,discard=on")
    expect(attach[3].get("boot")).toBe("order=sata0")
    expect(convertDisksToQcow2).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }))
    expect(prisma.statusHistory).not.toContain("converting_disks")
  })
})

describe("runXcpngWarmMigration network cut during the full copy (roadmap#315)", () => {
  const copies = () => sshCommands.filter(c => c.includes("dd if="))

  it("resumes the full copy from the same snapshot with what is left", { timeout: 20000 }, async () => {
    readCuts = 1
    changedBlocks = [[]]
    applyWallMs = 1000

    const err = await runToEnd("xcp-it-cut", makeConfig())

    expect(err).toBeNull()
    expect(vi.mocked(xapiSnapshotVm).mock.calls.filter(c => c[2] === `${XCPNG_SNAPSHOT_PREFIX}-full`)).toHaveLength(1)
    // the reader of the cut is stopped, a new one serves the same disk
    expect(readerTags("xcp-it-cut").filter(t => t === "full-0")).toHaveLength(2)
    expect(copies()[0]).toContain(`skip=0 count=${DISK_BYTES}`)
    expect(copies()[1]).toContain(`skip=${2 * GiB} count=${DISK_BYTES - 2 * GiB} seek=${2 * GiB}`)
    expect(hasLog("Disk 1: full copy interrupted (attempt 1 of 5)")).toBe(true)
    expect(prisma.row.bytesTransferred).toBe(BigInt(DISK_BYTES))
  })

  it("fails at once when the source cannot be read before the copy starts", { timeout: 20000 }, async () => {
    vi.mocked(startXapiReader).mockImplementation(async () => { throw new Error("no route to host") })

    const err = await runToEnd("xcp-it-cut-5", makeConfig())

    // The allocated map needs a reader first: nothing to resume yet.
    expect(err?.message).toContain("no route to host")
    expect(copies()).toHaveLength(0)
  })

  it("leaves nothing behind when cancelled while it waits to resume", { timeout: 20000 }, async () => {
    readCuts = 1
    hooks.onLog = msg => { if (msg.includes("interrupted (attempt 1")) cancelWarmMigrationJob("xcp-it-cut-cancel") }

    const err = await runToEnd("xcp-it-cut-cancel", makeConfig())

    expect(err?.message).toBe("Migration cancelled")
    expect(prisma.row.status).toBe("cancelled")
    expect(copies()).toHaveLength(1)
    expect(destroyed).toEqual(["OpaqueRef:snap1"])
    expect(sshCommands.some(c => c.includes("pvesm free"))).toBe(true)
  })

  it("resumes the checksum fallback without scanning again", { timeout: 20000 }, async () => {
    vmConfig = makeVmConfig("zfs-vol")
    vi.mocked(detectChangedExtentsByChecksum).mockResolvedValue([{ offset: 0, length: DISK_BYTES }])
    readCuts = 1

    const err = await runToEnd("xcp-it-cut-sum", makeConfig())

    expect(err).toBeNull()
    expect(detectChangedExtentsByChecksum).toHaveBeenCalledTimes(1)
    expect(copies()[1]).toContain(`skip=${2 * GiB}`)
    expect(readerTags("xcp-it-cut-sum").filter(t => t === "checksum-0")).toHaveLength(2)
  })
})

describe("runXcpngWarmMigration leftover snapshots (roadmap#315)", () => {
  it("removes what an earlier run could not, and carries on when it is still in use", { timeout: 20000 }, async () => {
    changedBlocks = [[]]
    vi.mocked(xapiFindSnapshotsByPrefix).mockResolvedValue(["OpaqueRef:old1", "OpaqueRef:old2"])
    vi.mocked(xapiDestroySnapshot).mockImplementation(async (_s, ref) => { if (ref === "OpaqueRef:old2") throw new Error("still in use"); destroyed.push(ref) })

    const err = await runToEnd("xcp-it-left", makeConfig())

    expect(err).toBeNull()
    expect(destroyed[0]).toBe("OpaqueRef:old1")
    // One attempt each: a disk the pool still holds must not delay the migration.
    expect(xapiDestroySnapshot).toHaveBeenCalledWith(expect.anything(), "OpaqueRef:old2", { attempts: 1 })
    expect(hasLog("Removed leftover warm snapshot OpaqueRef:old1")).toBe(true)
    expect(hasLog("still in use")).toBe(true)
  })
})

describe("runXcpngWarmMigration snapshot still in use after a failure (roadmap#315)", () => {
  it("tries again until the pool lets the disk go, with the source free to be migrated again", { timeout: 20000 }, async () => {
    applyFails = true
    let refusals = 4
    let lockFree = false
    vi.mocked(xapiDestroySnapshot).mockImplementation(async (_s, ref) => {
      if (refusals-- > 0) throw new Error("VDI_IN_USE")
      lockFree = acquireVmLock("conn-xcp:vm-uuid-1")
      if (lockFree) releaseVmLock("conn-xcp:vm-uuid-1")
      destroyed.push(ref)
    })

    const err = await runToEnd("xcp-it-inuse", makeConfig())

    expect(err?.message).toContain("error writing")
    expect(destroyed).toEqual(["OpaqueRef:snap1"])
    expect(lockFree).toBe(true)
    expect(messages().at(-1)).toBe("Warm snapshot OpaqueRef:snap1 removed from the source VM")
  })
})

describe("runXcpngWarmMigration failure cleanup", () => {
  it("frees the half-written target and drops its snapshot when the full pass fails, then lets the VM run again", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-applyfail"
    storageType = "lvm" // thick target: the mandatory zero step runs before the copy
    applyFails = true

    const err = await runToEnd(jobId, makeConfig())

    expect(err).toBeInstanceOf(Error)
    expect(err?.message.startsWith("block apply failed on disk 1: dd: error writing")).toBe(true)
    expect(prisma.row.status).toBe("failed")
    expect(prisma.row.error.startsWith("block apply failed")).toBe(true)
    expect(prisma.statusHistory).toEqual(["planning", "enabling_cbt", "preparing_disks", "full_copy", "failed"])
    expect(hasLog("Warm migration failed: block apply failed on disk 1")).toBe(true)

    // thick path: announced with its cap, refusal of the offload surfaced and the
    // streamed mode named, progress streamed with the average rate, completion
    // logged with mode and rate (roadmap#45 wording)
    expect(hasLog("Disk 1: zeroing thick target /dev/zvol/DatastoreVM/vm-900-disk-0 (15.0 GB)")).toBe(true)
    expect(messages().some(m => m.includes("Rate limit unlimited"))).toBe(true)
    expect(hasLog("Disk 1: the array refused the write-zeroes offload (Operation not supported); streaming zeros")).toBe(true)
    expect(messages().some(m => /^Disk 1: zeroed [\d.]+ of 15\.0 GB \(\d+ MB\/s average\)$/.test(m))).toBe(true)
    expect(messages().some(m => /^Disk 1: zeroed thick target \/dev\/zvol\/DatastoreVM\/vm-900-disk-0 in .* \(streamed zeros, \d+ MB\/s average, limit unlimited\)$/.test(m))).toBe(true)
    expect(prisma.migrationJob.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "preparing_disks", transferSpeed: expect.stringMatching(/^Zeroing: \d+ MB\/s$/) }),
    }))

    // cleanup: the tracked snapshot is gone, the reader torn down, the volume freed (never marked copied)
    expect(destroyed).toEqual(["OpaqueRef:snap1"])
    expect(xapiFindSnapshotsByPrefix).toHaveBeenCalledWith(expect.anything(), "OpaqueRef:vm", `${XCPNG_SNAPSHOT_PREFIX}-`)
    expect(stopXapiReader).toHaveBeenCalledTimes(1)
    expect(sshCommands).toContain("pvesm free 'DatastoreVM:vm-900-disk-0' 2>/dev/null")
    expect(hasLog("Kept target volume")).toBe(false)
    expect(pveSetVmConfig).not.toHaveBeenCalled()
    // nothing was copied: the VM shell this job created goes, so a retry can reuse
    // its VMID, and CBT is switched back off as it was (roadmap#57)
    expect(destroyPveVm).toHaveBeenCalledWith(expect.anything(), "pve1", 900)
    expect(hasLog("Removed target VM 900 created by this migration")).toBe(true)
    expect(xapiDisableCbt).toHaveBeenCalledWith(expect.anything(), "OpaqueRef:vdi0")
    expect(xapiLogout).toHaveBeenCalledTimes(1)

    // the per-VM lock was released: the same source VM can be migrated again
    applyFails = false
    storageType = "zfspool"
    changedBlocks = [[]]
    prisma = makeFakePrisma()
    const again = await runToEnd("xcp-it-applyfail-retry", makeConfig())
    expect(again).toBeNull()
    expect(prisma.row.status).toBe("completed")
    expect(hasLog("already running")).toBe(false)
  })

  it("retries a delta pass that failed once instead of failing the job (#1028)", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-delta-retry"
    // Delta 1 fails on its first attempt when its reader cannot attach, the
    // retry diffs from the same baseline and carries the data, delta 2 is empty.
    changedBlocks = [SMALL_DELTA, SMALL_DELTA, []]
    const base = vi.mocked(startXapiReader).getMockImplementation()!
    let failed = false
    vi.mocked(startXapiReader).mockImplementation(async (c, ip, t) => {
      if (!failed && t.sock.includes("delta-1")) { failed = true; throw new Error("orchestrator SSH timeout (30s)") }
      return base(c, ip, t)
    })

    const err = await runToEnd(jobId, makeConfig())

    expect(err).toBeNull()
    expect(prisma.row.status).toBe("completed")
    expect(hasLog("Delta pass 1 failed (attempt 1 of 5): orchestrator SSH timeout (30s)")).toBe(true)
    expect(hasLog("Delta pass 1:")).toBe(true)
    expect(hasLog("Delta pass 2:")).toBe(true)
    // the failed attempt's snapshot is dropped at once, the retry diffs from the full-pass baseline again
    expect(destroyed[0]).toBe("OpaqueRef:snap2")
    expect(xapiListChangedBlocks).toHaveBeenNthCalledWith(1, expect.anything(), "OpaqueRef:snapvdi1-0", "OpaqueRef:snapvdi2-0", DISK_BYTES)
    expect(xapiListChangedBlocks).toHaveBeenNthCalledWith(2, expect.anything(), "OpaqueRef:snapvdi1-0", "OpaqueRef:snapvdi3-0", DISK_BYTES)
    // the sweeps of a run that went through, not the failure cleanup
    expect(xapiFindSnapshotsByPrefix).toHaveBeenCalledTimes(2)
  })

  it("stops at the next check when the job is cancelled during the delta loop", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-cancel"
    changedBlocks = [SMALL_DELTA, SMALL_DELTA, SMALL_DELTA] // never converges on its own
    hooks.onLog = msg => { if (msg.startsWith("Delta pass 1:")) cancelWarmMigrationJob(jobId) }
    // the belt-and-braces prefix sweep failing must not hide the cancellation
    vi.mocked(xapiFindSnapshotsByPrefix).mockRejectedValue(new Error("SESSION_INVALID"))

    const err = await runToEnd(jobId, makeConfig())

    expect(err?.message).toBe("Migration cancelled")
    expect(prisma.row.status).toBe("cancelled")
    expect(prisma.row.error).toBe("Migration cancelled")
    expect(hasLog("Delta pass 1:")).toBe(true)
    expect(hasLog("Delta pass 2:")).toBe(false)
    expect(xapiCleanShutdown).not.toHaveBeenCalled()
    // the full snapshot went with the first delta pass; the delta-1 baseline is dropped by cleanup
    expect(createdSnapshots()).toBe(2)
    expect(destroyed).toEqual(["OpaqueRef:snap1", "OpaqueRef:snap2"])
    // the full pass completed, so the target holds a consistent copy: kept, not freed
    expect(sshCommands.some(c => c.startsWith("pvesm free"))).toBe(false)
    expect(hasLog("Kept target volume DatastoreVM:vm-900-disk-0: it holds a completed copy")).toBe(true)
    expect(pveSetVmConfig).not.toHaveBeenCalled()
    expect(xapiLogout).toHaveBeenCalledTimes(1)
  })

  it("frees the completed copy when the operator cancelled with the target removed", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-cancel-remove"
    changedBlocks = [SMALL_DELTA, SMALL_DELTA, SMALL_DELTA]
    hooks.onLog = msg => { if (msg.startsWith("Delta pass 1:")) { requestCancelRemovesTarget(jobId); cancelWarmMigrationJob(jobId) } }

    const err = await runToEnd(jobId, makeConfig())

    expect(err?.message).toBe("Migration cancelled")
    expect(sshCommands).toContain("pvesm free 'DatastoreVM:vm-900-disk-0' 2>/dev/null")
    expect(hasLog("Kept target volume")).toBe(false)
    expect(hasLog("Removed target volume DatastoreVM:vm-900-disk-0, as asked when cancelling")).toBe(true)
  })

  it("names the snapshots it could not remove instead of failing silently", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-leftover"
    applyFails = true
    storageType = "rbd"
    rbdMapped = true
    vi.mocked(xapiDestroySnapshot).mockImplementation(async (_s, ref) => {
      if (ref === "OpaqueRef:stuck") throw new Error("VDI_IN_USE")
      destroyed.push(ref)
    })
    vi.mocked(xapiDestroySnapshot).mockRejectedValueOnce(new Error("VDI_IN_USE"))
    vi.mocked(xapiFindSnapshotsByPrefix).mockResolvedValueOnce([]).mockResolvedValue(["OpaqueRef:snap1", "OpaqueRef:old", "OpaqueRef:stuck"])

    const err = await runToEnd(jobId, makeConfig())

    expect(err?.message.startsWith("block apply failed")).toBe(true)
    expect(hasLog("Warning: could not remove warm snapshot OpaqueRef:snap1: VDI_IN_USE; delete it on the XCP-ng pool")).toBe(true)
    // the older leftover is removed at once; the one that failed only by the later tries (roadmap#315); the stuck one is named
    expect(destroyed).toEqual(["OpaqueRef:old", "OpaqueRef:snap1"])
    expect(hasLog("Removed leftover warm snapshot OpaqueRef:old from the source VM")).toBe(true)
    expect(hasLog("Warning: could not remove warm snapshot OpaqueRef:stuck: VDI_IN_USE")).toBe(true)
    // Ceph: the mapped device is unmapped before the volume is freed
    const unmapIdx = sshCommands.indexOf("rbd unmap '/dev/rbd0' 2>/dev/null")
    const freeIdx = sshCommands.indexOf("pvesm free 'DatastoreVM:vm-900-disk-0' 2>/dev/null")
    expect(unmapIdx).toBeGreaterThan(-1)
    expect(freeIdx).toBeGreaterThan(unmapIdx)
  })

  it("releases the kernel RBD mapping before attaching a completed Ceph copy (roadmap#57)", { timeout: 20000 }, async () => {
    storageType = "rbd"
    rbdMapped = true
    changedBlocks = [[]]

    const err = await runToEnd("xcp-it-rbd-success", makeConfig())

    expect(err).toBeNull()
    expect(prisma.row.status).toBe("completed")
    const unmap = vi.mocked(executeSSH).mock.calls.findIndex(c => c[2] === "rbd unmap '/dev/rbd0' 2>/dev/null")
    expect(unmap).toBeGreaterThan(-1)
    // before the attach: on a KRBD storage PVE maps the image itself when the VM starts
    expect(vi.mocked(executeSSH).mock.invocationCallOrder[unmap]).toBeLessThan(vi.mocked(pveSetVmConfig).mock.invocationCallOrder[0])
  })

  it("leaves alone the CBT a backup product had enabled on the source (roadmap#57)", { timeout: 20000 }, async () => {
    vi.mocked(xapiEnableCbt).mockResolvedValue(false) // already on before the job
    applyFails = true

    const err = await runToEnd("xcp-it-cbt-preexisting", makeConfig())

    expect(err).toBeInstanceOf(Error)
    expect(hasLog("CBT enabled on 0 of 1 source disk(s), already on for the others (left as is)")).toBe(true)
    expect(destroyPveVm).toHaveBeenCalledWith(expect.anything(), "pve1", 900)
    expect(xapiDisableCbt).not.toHaveBeenCalled()
  })

  it("keeps the completed copy when the attach fails at cutover", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-attachfail"
    changedBlocks = [[]]
    vi.mocked(pveSetVmConfig).mockRejectedValue(new Error("storage 'DatastoreVM' is not online"))

    const err = await runToEnd(jobId, makeConfig())

    expect(err?.message).toBe("FATAL: could not attach target disks at cutover: storage 'DatastoreVM' is not online")
    expect(prisma.row.status).toBe("failed")
    expect(prisma.statusHistory).toEqual(["planning", "enabling_cbt", "preparing_disks", "full_copy", "delta_sync", "cutover", "verify", "failed"])
    // never boot a VM with unattached disks
    expect(pveCalls.some(c => c.path.endsWith("/status/start"))).toBe(false)
    // the source is already off and CBT already disabled: the copy is complete, so it is kept (#612)
    expect(xapiDisableCbt).toHaveBeenCalledTimes(1)
    expect(sshCommands.some(c => c.startsWith("pvesm free"))).toBe(false)
    expect(hasLog("Kept target volume DatastoreVM:vm-900-disk-0: it holds a completed copy of the source disk")).toBe(true)
    // destroying the VM would take the kept vm-900-disk-0 with it
    expect(destroyPveVm).not.toHaveBeenCalled()
    expect(hasLog("Kept target VM 900: it holds a completed copy of the source disk")).toBe(true)
    expect(destroyed).toHaveLength(3) // full, delta-1, cutover: nothing left on the pool
    expect(xapiLogout).toHaveBeenCalledTimes(1)
  })
})

describe("runXcpngWarmMigration refusals at planning", () => {
  const noVmCreated = () => expect(pveCalls.some(c => c.method === "POST")).toBe(false)

  it("refuses a connection that goes through Xen Orchestra", { timeout: 20000 }, async () => {
    connRow = { ...connRow, subType: "xo" }

    const err = await runToEnd("xcp-it-xo", makeConfig())

    expect(err?.message).toContain("this connection goes through Xen Orchestra, which only supports offline migration")
    expect(prisma.row.status).toBe("failed")
    expect(prisma.row.error).toContain("Xen Orchestra")
    expect(xapiLogin).not.toHaveBeenCalled()
    noVmCreated()
    expect(xapiLogout).not.toHaveBeenCalled()
  })

  it("refuses a second run for a source VM that is already migrating", { timeout: 20000 }, async () => {
    const config = makeConfig()
    const vmKey = `${config.sourceConnectionId}:${config.sourceVmId}`
    expect(acquireVmLock(vmKey)).toBe(true)
    try {
      const err = await runToEnd("xcp-it-locked", config)
      expect(err?.message).toContain("A warm migration is already running for this source VM")
      expect(prisma.row.status).toBe("failed")
      expect(prisma.connection.findUnique).not.toHaveBeenCalled()
    } finally {
      releaseVmLock(vmKey)
    }
    // the refused run must not have released a lock it never held
    expect(acquireVmLock(vmKey)).toBe(true)
    releaseVmLock(vmKey)
  })

  it("refuses a file-based target storage", { timeout: 20000 }, async () => {
    storageType = "nfs"

    const err = await runToEnd("xcp-it-filestorage", makeConfig())

    expect(err?.message).toContain('"DatastoreVM" is file-based (nfs)')
    expect(prisma.row.status).toBe("failed")
    noVmCreated()
    expect(xapiLogout).toHaveBeenCalledTimes(1)
  })

  it("refuses a node without the NBD tooling", { timeout: 20000 }, async () => {
    vi.mocked(checkNbdNodePreflight).mockResolvedValue({ ok: false, missing: ["nbdkit", "nbdinfo"] })

    const err = await runToEnd("xcp-it-preflight", makeConfig())

    expect(err?.message).toContain("missing the NBD tooling for warm migration (nbdkit, nbdinfo)")
    expect(err?.message).toContain("apt install nbdkit nbd-client libnbd-bin")
    noVmCreated()
  })

  it("tells the operator how to enable NBD on the pool when no network offers it", { timeout: 20000 }, async () => {
    vi.mocked(xapiNbdEnabled).mockResolvedValue(false)

    const err = await runToEnd("xcp-it-nonbd", makeConfig())

    expect(err?.message).toContain("xe network-param-add uuid=net-uuid-1 param-name=purpose param-key=nbd")
    noVmCreated()
  })

  it("stops a job cancelled during planning before any target VM exists", { timeout: 20000 }, async () => {
    const jobId = "xcp-it-cancel-planning"
    hooks.onLog = msg => { if (msg.startsWith("NBD tooling preflight OK")) cancelWarmMigrationJob(jobId) }

    const err = await runToEnd(jobId, makeConfig())

    expect(err?.message).toBe("Migration cancelled")
    expect(prisma.row.status).toBe("cancelled")
    expect(prisma.statusHistory).toEqual(["planning", "cancelled"])
    expect(xapiEnableCbt).not.toHaveBeenCalled()
    noVmCreated()
    expect(xapiLogout).toHaveBeenCalledTimes(1)
  })

  it("refuses a VM without disks", { timeout: 20000 }, async () => {
    vmConfig = { ...makeVmConfig(), disks: [] }

    const err = await runToEnd("xcp-it-nodisks", makeConfig())

    expect(err?.message).toBe("VM has no disks to migrate")
    noVmCreated()
  })
})
