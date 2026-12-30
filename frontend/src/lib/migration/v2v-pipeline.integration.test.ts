import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

/**
 * Integration test for runV2vMigrationPipeline (#738).
 *
 * Drives the real pipeline end to end with every external dependency mocked:
 * SSH commands are answered by a router keyed on the command shape, virt-v2v
 * runs are scripted through queueV2vRuns(), the PVE API and the DB are fakes.
 * The hyperv + diskPaths source is used on purpose: it needs no credentials,
 * no SMB mount and no SOAP, so the run lands on the conversion phase (where
 * the multi-boot behaviour lives) with a minimal harness.
 *
 * Everything runs under fake timers: the pipeline sleeps 5s per poll and the
 * operator gate polls every 3s, so real timers would cost minutes.
 */

// The root-choice gate timeout is read from the env at module load, so it must
// be set before ./v2v-pipeline is imported. 9s = three 3s gate polls.
vi.hoisted(() => {
  process.env.V2V_ROOT_CHOICE_TIMEOUT_MS = "9000"
})

// The ESXi host key is confirmed in ProxCenter (the SSH test of the connection).
const esxiTrust = vi.hoisted(() => ({
  value: { lines: ["10.0.0.5 ecdsa-sha2-nistp256 AAAAtest"], keyTypes: ["ecdsa-sha2-nistp256"], sha256Hex: ["ab"] },
}))
vi.mock("@/lib/ssh/host-key-store", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/ssh/host-key-store")>()
  return { ...actual, trustedKnownHosts: vi.fn(async () => esxiTrust.value) }
})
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
vi.mock("@/lib/ssh/node-endpoint", async () => ({
  ...(await import("@/lib/ssh/node-endpoint-core")),
  resolveNodeSshEndpoint: vi.fn(),
}))
vi.mock("./job-heartbeat", () => ({ startJobHeartbeat: vi.fn() }))
vi.mock("./pve-vm-config", () => ({ pveSetVmConfig: vi.fn(), destroyPveVm: vi.fn() }))
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }))
// Per-disk target storage (#317, lot 2): the vCenter and esxi-direct paths read
// the source disk list over SOAP, and the vCenter path downloads the disks over
// NFC before virt-v2v runs; both are stubbed so a run reaches the import loop.
vi.mock("@/lib/vmware/soap", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/vmware/soap")>()
  return { ...actual, soapLogin: vi.fn(), soapLogout: vi.fn(), soapGetVmConfig: vi.fn(), parseVmConfig: vi.fn() }
})
vi.mock("@/lib/crypto/secret", () => ({ decryptSecret: vi.fn(() => "root:pw") }))
vi.mock("./nfc-export", () => ({ runVcenterNfcExport: vi.fn() }))
// Hyper-V source with credentials (#1255): the WinRM client answers from these fakes.
const hypervFake = vi.hoisted(() => ({
  getVmReadiness: async () => ({ state: "Off", checkpointCount: 0 }),
  getVM: async (..._args: any[]): Promise<any> => ({}),
}))
vi.mock("@/lib/hyperv/client", () => ({
  HyperVClient: class {
    getVmReadiness(...args: any[]) { return (hypervFake.getVmReadiness as any)(...args) }
    getVM(...args: any[]) { return hypervFake.getVM(...args) }
  },
}))

// Nutanix source without diskPaths: the pipeline downloads each disk image with curl.
const nutanixFake = vi.hoisted(() => ({ deleteImage: [] as string[] }))
vi.mock("@/lib/nutanix/client", () => ({
  NutanixClient: class {
    async listDisks() { return [{ uuid: "disk-a", sizeBytes: 1073741824 }] }
    async createDiskImage() { return { imageUuid: "img-a", taskUuid: "" } }
    async waitForTask() {}
    getDiskDownloadUrl(uuid: string) { return `https://prism.example:9440/api/nutanix/v3/images/${uuid}/file` }
    getAuthHeader() { return "Basic eDp5" }
    async deleteImage(uuid: string) { nutanixFake.deleteImage.push(uuid) }
  },
}))

import { executeSSH } from "@/lib/ssh/exec"
import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { getTenantPrisma } from "@/lib/tenant"
import { resolveNodeSshEndpoint } from "@/lib/ssh/node-endpoint"
import { startJobHeartbeat } from "./job-heartbeat"
import { pveSetVmConfig, destroyPveVm } from "./pve-vm-config"
import { audit } from "@/lib/audit"
import { soapLogin, soapLogout, soapGetVmConfig, parseVmConfig } from "@/lib/vmware/soap"
import { diskCopyTimeoutMs } from "./disk-copy-timeout"
import { runVcenterNfcExport } from "./nfc-export"
import { stopProcessGroupCommand } from "./remote-commands"
import {
  __setCancelledForTest,
  runV2vMigrationPipeline,
  requestV2vRootChoice,
  V2V_AWAITING_ROOT_CHOICE_STEP,
  type V2vMigrationConfig,
} from "./v2v-pipeline"

// ── virt-v2v output fixtures ──
// Real capture from discussion #738 (typographic quotes included): one real
// root plus snapper snapshot subvolumes of the same system.
const MULTIBOOT_PROMPT_SNAPPER = `[   3.8] Inspecting the source

***
Dual- or multi-boot operating system detected.  Choose the root filesystem
that contains the main operating system from the list below:

 [1] /dev/sda (13.3)
 [2] btrfsvol:/dev/sda/.snapshots/1/snapshot (13.3)
 [3] btrfsvol:/dev/sda/.snapshots/2/snapshot (13.3)

Enter a number between 1 and 3, or ‘exit’: { "message": "exception: End_of_file", "type": "error" }
virt-v2v: error: exception: End_of_file
`

// Same prompt with a second real root: a genuine dual boot, nothing to pick
// automatically.
const MULTIBOOT_PROMPT_DUAL = `[   3.8] Inspecting the source

***
Dual- or multi-boot operating system detected.  Choose the root filesystem
that contains the main operating system from the list below:

 [1] /dev/sda (13.3)
 [2] btrfsvol:/dev/sda/.snapshots/1/snapshot (13.3)
 [3] btrfsvol:/dev/sda/.snapshots/2/snapshot (13.3)
 [4] /dev/sdb1 (Debian GNU/Linux 12)

Enter a number between 1 and 4, or ‘exit’: { "message": "exception: End_of_file", "type": "error" }
virt-v2v: error: exception: End_of_file
`

const SUCCESS_LOG = `[   0.0] Setting up the source: -i disk /mnt/hyperv/vm.vhdx
[   1.5] Opening the source
[   3.8] Inspecting the source
[  12.9] Converting Ubuntu 22.04 to run on KVM
[ 136.0] Copying disk 1/1
[ 400.9] Creating output metadata
[ 401.0] Finishing off
`

// A failure that has nothing to do with root selection.
const PLAIN_FAILURE_LOG = `[   3.8] Inspecting the source
virt-v2v: error: inspection could not detect the source guest (or physical machine).
`

// What the read-only probe reports for a C: with etc, bin and share at its root (#1602, lab 19/12).
const LOOKALIKE_PROBE = [
  "fs /dev/sda2", "root /dev/sda2 Windows/bin/etc/share/", "dir /dev/sda2 /etc", "dir /dev/sda2 /bin", "dir /dev/sda2 /share",
  "path /dev/sda2 /windows /Windows dir", "path /dev/sda2 /windows/system32 /Windows/System32 dir",
  "path /dev/sda2 /windows/system32/config /Windows/System32/config dir", "path /dev/sda2 /windows/system32/cmd.exe /Windows/System32/cmd.exe file", "end",
].join("\n")
const LOOKALIKE_DIAGNOSIS = "Guest inspection found no operating system: on /dev/sda2, the root of C: holds the folders etc, bin and share, which libguestfs takes for a Linux /usr/local, so it never looks for Windows there. Rename or move them in the source guest, then migrate again"

// ── SSH command router ──

interface ScriptedRun {
  /** null = virt-v2v never writes its exit marker: still running. */
  exit: number | null
  log: string
  /** Arm the cancel of this job the first time the exit marker is read (roadmap#217). */
  cancelJobId?: string
}

const PVE_CONN = { id: "conn-target", baseUrl: "https://pve.example:8006", apiToken: "root@pam!t=x", insecureDev: true }

let scriptedRuns: ScriptedRun[]
let currentRun: ScriptedRun | null
/** Inner virt-v2v commands, un-escaped, in launch order. */
let v2vLaunches: string[]
/** What Phase 6 "ls -1 <outputDir>" reports as converted disk files. */
let diskListing: string
/** Answer of the online-disks virt-customize run (Phase 4.5), null = the run fails. */
let onlineDisksAnswer: string | null
/**
 * Output of the adoption attempt (#292: `mkdir -p images/<vmid> && stat && mv -n
 * && echo ADOPT_OK`). Empty = rename refused, so the pipeline falls back to
 * `qm disk import`, which is what every pre-#292 test exercised.
 */
let adoptAnswer: string
/** Report of the read-only probe of a failed inspection (#1602), and its launches. */
let probeReport: string
let probeLaunches: string[]
/** Report of the free-space probe of the system drive (discussion 1657), and its launches. */
let spaceReport: string
let spaceLaunches: string[]

function queueV2vRuns(runs: ScriptedRun[]) {
  scriptedRuns.push(...runs)
}

function ok(output = "") {
  return { success: true as const, output }
}

/** Reverse shellEscape's single-quote wrapping (one level). */
function unescapeSingleQuoted(s: string): string {
  const t = s.trim()
  if (!t.startsWith("'") || !t.endsWith("'")) return t
  return t.slice(1, -1).replaceAll("'\\''", "'")
}

// Target node reached through a shared public address with its own port, the
// layout where only the per-node port tells the nodes apart.
const NODE_SSH = { host: "203.0.113.10", port: 2202, source: "override" as const }

/** What qemu-img says of a downloaded VMDK besides its own file. */
let vmdkInfo: object = {}
afterEach(() => { vmdkInfo = {} })

async function sshRouter(_connId: string, _host: string, command: string) {
  if (command.startsWith("mkdir -p ") && command.includes("inspect-probe.done")) { probeLaunches.push(command); return ok("") }
  if (command.startsWith("cat ") && command.includes("/inspect-probe.done")) return ok("done")
  if (command.startsWith("cat ") && command.includes("/inspect-probe.txt")) return ok(probeReport)
  if (command.startsWith("mkdir -p ") && command.includes("space-probe.done")) { spaceLaunches.push(command); return ok("") }
  if (command.startsWith("cat ") && command.includes("/space-probe.done")) return ok("done")
  if (command.startsWith("cat ") && command.includes("/space-probe.txt")) return ok(spaceReport)
  if (command.startsWith("nohup bash -c ")) {
    const tail = " > /dev/null 2>&1 & echo $!"
    let inner = unescapeSingleQuoted(command.slice("nohup bash -c ".length, command.lastIndexOf(tail)))
    // virt-v2v leads a process group of its own (roadmap#217): one more level.
    const grouped = "exec setsid bash -c "
    if (inner.startsWith(grouped)) inner = unescapeSingleQuoted(inner.slice(grouped.length))
    v2vLaunches.push(inner)
    currentRun = scriptedRuns.shift() ?? { exit: 0, log: "" }
    return ok("4242") // fake pid
  }
  if (command.startsWith("which ")) return ok("/usr/bin/virt-v2v")
  if (command.startsWith("virt-v2v --help")) return ok("yes") // --block-driver probe
  if (command.startsWith("cat ") && command.includes("/v2v.exit")) {
    if (currentRun?.exit === null) {
      if (currentRun.cancelJobId) __setCancelledForTest(currentRun.cancelJobId, true)
      return ok("RUNNING")
    }
    return ok(String(currentRun?.exit ?? 0))
  }
  if ((command.startsWith("tail -c 4000 ") || command.startsWith("cat ")) && command.includes("/v2v.log")) {
    return ok(currentRun?.log ?? "")
  }
  if (command.startsWith("cat ") && command.includes("*.xml")) return ok("") // no domain XML: fallback VM config
  if (command.startsWith("ls -1 ")) return ok(diskListing)
  // Phase 4.5: the converted disks, then the online-disks script for a Windows with data disks.
  if (command.startsWith("find ") && command.includes('-name "*-sd*"')) {
    const dir = /^find '([^']+)'/.exec(command)?.[1]
    return ok(diskListing.split("\n").filter(Boolean).map(f => `${dir}/${f}`).join("\n"))
  }
  if (command.includes("virt-customize --no-network")) {
    return onlineDisksAnswer === null ? { success: false as const, output: "virt-customize: error: no operating systems were found" } : ok(onlineDisksAnswer)
  }
  if (command.startsWith("mkdir -p ") && command.includes("echo ADOPT_OK")) {
    return ok(adoptAnswer)
  }
  if (command.startsWith("qm disk import ")) {
    return ok("Successfully imported disk as 'unused0:local:120/vm-120-disk-0.qcow2'")
  }
  if (command.startsWith("du -s --block-size=1 ")) return ok("1073741824")
  // Post-copy integrity check (roadmap#1): a clean qcow2 of the expected size.
  if (command.startsWith("qemu-img check ")) return ok('{"corruptions": 0, "leaks": 0, "check-errors": 0}\nQEMU_IMG_CHECK_RC=0')
  if (command.startsWith("qemu-img info -f vmdk ")) {
    const path = /'([^']+)'/.exec(command)![1]
    return ok(JSON.stringify({ format: "vmdk", filename: path, "format-specific": { data: { extents: [{ filename: path }] } }, ...vmdkInfo }))
  }
  if (command.startsWith("qemu-img info ")) return ok('{"virtual-size": 1073741824, "format": "qcow2"}')
  // Block target: the region hash script runs once per side and prints one
  // `R<index> <sha256>` line per sampled region; identical hashes = clean copy.
  if (command.includes("proxcenter-integrity.")) {
    const tags = [...command.matchAll(/echo "R(\d+) \$\(sha256sum/g)].map(m => m[1])
    return ok(tags.map(t => `R${t} ${"ab".repeat(32)}`).join("\n"))
  }
  // Per-disk target storage (#317, lot 2): a block storage named "thin" answers
  // like LVM-thin, and the vCenter / esxi-direct paths find their tools in place.
  if (command.startsWith("which nbdkit")) return ok("ok")
  if (command.startsWith("stat -c %s ")) return ok("1073741824") // size of a converted image
  if (command.startsWith("pvesm alloc ")) {
    const m = /pvesm alloc '([^']+)' \d+ '([^']+)'/.exec(command)
    return ok(`successfully created '${m?.[1]}:${m?.[2]}'`)
  }
  if (command.startsWith("pvesm path ")) {
    const m = /pvesm path '[^:]+:([^']+)'/.exec(command)
    return ok(`/dev/thin/${m?.[1]}`)
  }
  if (command.startsWith("ssh-agent -a ")) return ok("SSH_AGENT_PID=4343; export SSH_AGENT_PID;") // esxi-direct per-job agent
  // mkdir -p, rm -f, rm -rf, find ... -delete, kill, umount: plain success
  return ok("")
}

async function pveRouter(_conn: unknown, path: string, init?: { method?: string }) {
  if (path === "/cluster/nextid") return "120"
  // VM create accepted; falsy return skips the task-status polling
  if (path.endsWith("/qemu") && init?.method === "POST") return ""
  if (path.startsWith("/storage/")) return { type: "dir" }
  // Node-level storage status: the direct-write gate (#292) requires the
  // storage to be positively active before staging the conversion on it.
  if (/^\/nodes\/[^/]+\/storage\/[^/]+\/status$/.test(path)) return { active: 1 }
  return {}
}

// ── Job row fake ──

function makeFakePrisma() {
  const row: Record<string, any> = { config: {}, logs: [] as any[], progress: 0 }
  const stepHistory: string[] = []
  const update = vi.fn(async ({ data }: any) => {
    if (data.currentStep !== undefined) stepHistory.push(data.currentStep)
    Object.assign(row, data)
    return row
  })
  return {
    row,
    stepHistory,
    migrationJob: {
      findUnique: vi.fn(async () => ({ ...row })),
      update,
    },
    connection: {
      // No apiTokenEnc: the hyperv SMB auto-mount phase is skipped entirely.
      findUnique: vi.fn(async () => ({ baseUrl: "https://hyperv.local", apiTokenEnc: null, hypervShareName: null })),
    },
  }
}

let prisma: ReturnType<typeof makeFakePrisma>

const messages = () => (prisma.row.logs as Array<{ msg: string }>).map(l => l.msg)

function makeConfig(overrides: Partial<V2vMigrationConfig> = {}): V2vMigrationConfig {
  return {
    sourceConnectionId: "conn-src",
    sourceVmId: "vm-1",
    sourceVmName: "testvm",
    sourceType: "hyperv",
    targetConnectionId: "conn-target",
    targetNode: "pve1",
    targetStorage: "local",
    networkBridge: "vmbr0",
    startAfterMigration: false,
    diskPaths: ["/mnt/hyperv/vm.vhdx"],
    ...overrides,
  }
}

/** Run the pipeline to completion under fake timers (the poll loops sleep 3-5s). */
async function runPipelineToEnd(jobId: string, config: V2vMigrationConfig): Promise<void> {
  let settled = false
  const run = runV2vMigrationPipeline(jobId, config, "tenant-test").finally(() => {
    settled = true
  })
  for (let i = 0; i < 600 && !settled; i++) {
    await vi.advanceTimersByTimeAsync(1000)
  }
  if (!settled) throw new Error("pipeline did not settle within the fake-time budget")
  await run
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  scriptedRuns = []
  currentRun = null
  v2vLaunches = []
  diskListing = "testvm-sda\n"
  onlineDisksAnswer = ""
  adoptAnswer = ""
  probeReport = ""
  probeLaunches = []
  spaceReport = ""
  spaceLaunches = []
  prisma = makeFakePrisma()
  vi.mocked(getTenantPrisma).mockImplementation(() => prisma as any)
  vi.mocked(getConnectionById).mockResolvedValue(PVE_CONN as any)
  vi.mocked(resolveNodeSshEndpoint).mockResolvedValue(NODE_SSH)
  vi.mocked(startJobHeartbeat).mockReturnValue(() => {})
  vi.mocked(pveSetVmConfig).mockResolvedValue(undefined as any)
  vi.mocked(destroyPveVm).mockResolvedValue(undefined as any)
  vi.mocked(audit).mockResolvedValue("audit-1" as any)
  vi.mocked(executeSSH).mockImplementation(sshRouter as any)
  vi.mocked(pveFetch).mockImplementation(pveRouter as any)
  vi.mocked(soapLogin).mockResolvedValue({} as any)
  vi.mocked(soapLogout).mockResolvedValue(undefined)
  vi.mocked(soapGetVmConfig).mockResolvedValue("<xml/>")
  // One downloaded VMDK per source disk, in disk order, like the real export.
  vi.mocked(runVcenterNfcExport).mockImplementation(async p =>
    Array.from({ length: p.sourceVmwareConfig?.disks.length ?? 1 }, (_, i) => `${p.outputDir}/disk-${i}.vmdk`),
  )
})

afterEach(() => {
  vi.useRealTimers()
})

describe("runV2vMigrationPipeline multi-boot recovery (#738)", () => {
  it("retries once with the only real root when the others are snapper snapshots", { timeout: 15000 }, async () => {
    queueV2vRuns([
      { exit: 1, log: MULTIBOOT_PROMPT_SNAPPER },
      { exit: 0, log: SUCCESS_LOG },
    ])

    await runPipelineToEnd("v2v-it-auto", makeConfig())

    expect(v2vLaunches).toHaveLength(2)
    expect(v2vLaunches[0]).not.toContain("--root")
    expect(v2vLaunches[1]).toContain("--root '/dev/sda'")
    const logs = messages()
    expect(logs.some(m => m.includes("Guest inspection found 3 candidate(s)"))).toBe(true)
    expect(logs.some(m => m.includes("[1] /dev/sda (13.3)"))).toBe(true)
    expect(logs.some(m => m.includes("Selecting /dev/sda"))).toBe(true)
    // and the pipeline went on past the conversion, all the way to the end
    expect(logs.some(m => m.includes("virt-v2v conversion completed"))).toBe(true)
    expect(prisma.row.status).toBe("completed")
    expect(destroyPveVm).not.toHaveBeenCalled()
  })

  it("parks the job for the operator when two real roots remain, then resumes with the pick", { timeout: 15000 }, async () => {
    const jobId = "v2v-it-gate"
    queueV2vRuns([
      { exit: 1, log: MULTIBOOT_PROMPT_DUAL },
      { exit: 0, log: SUCCESS_LOG },
    ])
    // Operator double: watches the row from a (fake) timer and answers as soon
    // as the job parks. Answering earlier would be wiped by the gate's entry
    // purge, exactly like a stale pick from a previous gate.
    const answer = setInterval(() => {
      if (prisma.row.currentStep === V2V_AWAITING_ROOT_CHOICE_STEP) {
        clearInterval(answer)
        requestV2vRootChoice(jobId, "/dev/sdb1")
      }
    }, 200)

    try {
      await runPipelineToEnd(jobId, makeConfig())
    } finally {
      clearInterval(answer)
    }

    expect(prisma.stepHistory).toContain(V2V_AWAITING_ROOT_CHOICE_STEP)
    // Only the two real roots are offered, the snapshot subvolumes are not.
    expect(prisma.row.config.v2vRootCandidates).toEqual([
      { device: "/dev/sda", description: "13.3" },
      { device: "/dev/sdb1", description: "Debian GNU/Linux 12" },
    ])
    expect(v2vLaunches).toHaveLength(2)
    expect(v2vLaunches[1]).toContain("--root '/dev/sdb1'")
    expect(messages().some(m => m.includes("Operator chose /dev/sdb1"))).toBe(true)
    expect(prisma.row.status).toBe("completed")
  })

  it("fails with the candidate hint when nobody picks before the gate expires", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 1, log: MULTIBOOT_PROMPT_DUAL }])

    await runPipelineToEnd("v2v-it-expiry", makeConfig())

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain("Root filesystem (advanced)")
    expect(String(prisma.row.error)).toContain("/dev/sda")
    expect(String(prisma.row.error)).toContain("/dev/sdb1")
    expect(v2vLaunches).toHaveLength(1) // no pick, no retry
    expect(destroyPveVm).not.toHaveBeenCalled()
  })

  it("puts a pinned config.v2vRoot on the first command and never enters the gate", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])

    await runPipelineToEnd("v2v-it-pinned", makeConfig({ v2vRoot: "/dev/sda1" }))

    expect(v2vLaunches).toHaveLength(1)
    expect(v2vLaunches[0]).toContain("--root '/dev/sda1'")
    expect(prisma.stepHistory).not.toContain(V2V_AWAITING_ROOT_CHOICE_STEP)
    expect(prisma.row.status).toBe("completed")
  })

  it("rejects an unsafe config.v2vRoot before any virt-v2v launch", { timeout: 15000 }, async () => {
    await runPipelineToEnd("v2v-it-badroot", makeConfig({ v2vRoot: "/dev/sda1; reboot" }))

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain('Invalid root filesystem "/dev/sda1; reboot"')
    expect(v2vLaunches).toHaveLength(0)
    expect(destroyPveVm).not.toHaveBeenCalled()
  })
})

describe("runV2vMigrationPipeline target node SSH endpoint", () => {
  it("runs every command on the target node's own address and port", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])

    await runPipelineToEnd("v2v-it-endpoint", makeConfig())

    expect(prisma.row.status).toBe("completed")
    expect(resolveNodeSshEndpoint).toHaveBeenCalledWith(PVE_CONN, expect.any(String))
    const targets = vi.mocked(executeSSH).mock.calls.map(c => c[1])
    expect(targets.length).toBeGreaterThan(0)
    expect(targets.every(t => t === NODE_SSH)).toBe(true)
    expect(messages().some(m => m.includes("(203.0.113.10:2202)"))).toBe(true)
  })
})

describe("runV2vMigrationPipeline guest inspection without a system (#1602)", () => {
  it("examines the Hyper-V disks read-only and puts the cause in the log and the error", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 1, log: PLAIN_FAILURE_LOG }])
    probeReport = LOOKALIKE_PROBE

    await runPipelineToEnd("v2v-it-noroot-hyperv", makeConfig())

    expect(prisma.row.status).toBe("failed")
    expect(probeLaunches).toHaveLength(1)
    expect(probeLaunches[0]).toContain("-a '\\''/mnt/hyperv/vm.vhdx'\\''")
    expect(messages()).toContain(LOOKALIKE_DIAGNOSIS)
    expect(String(prisma.row.error)).toContain(`Hint: ${LOOKALIKE_DIAGNOSIS}`)
    expect(v2vLaunches).toHaveLength(1)
  })

  it("says when the probe stopped early, and never probes another failure", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 1, log: PLAIN_FAILURE_LOG }])
    probeReport = ""
    await runPipelineToEnd("v2v-it-noroot-silent", makeConfig())
    expect(String(prisma.row.error)).toContain("Guest inspection found no operating system, and the examination of the disks stopped before it could say why")

    probeLaunches = []
    queueV2vRuns([{ exit: 1, log: "virt-v2v: error: libguestfs error: could not create appliance\n" }])
    await runPipelineToEnd("v2v-it-other-failure", makeConfig())
    expect(probeLaunches).toHaveLength(0)
  })
})

describe("runV2vMigrationPipeline cleanup guard (#738)", () => {
  it("does not destroy anything when the conversion fails before the VM exists", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 1, log: PLAIN_FAILURE_LOG }])

    await runPipelineToEnd("v2v-it-novm", makeConfig())

    expect(prisma.row.status).toBe("failed")
    // The VMID was only a reservation: nothing to destroy, nothing to advise.
    expect(destroyPveVm).not.toHaveBeenCalled()
    expect(messages().some(m => m.includes("qm destroy"))).toBe(false)
  })

  it("destroys the created VM when a step after the create fails", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "" // Phase 6 finds no converted disks and throws, after the create

    await runPipelineToEnd("v2v-it-partial", makeConfig())

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain("produced no disk files")
    expect(destroyPveVm).toHaveBeenCalledTimes(1)
    expect(destroyPveVm).toHaveBeenCalledWith(expect.objectContaining({ id: "conn-target" }), "pve1", 120)
    expect(messages().some(m => m.includes("Cleaned up partial VM 120"))).toBe(true)
  })
})

describe("runV2vMigrationPipeline direct storage write (#292)", () => {
  const sshCommands = () => vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))

  it("converts onto the storage and adopts the disk by rename, no qm disk import", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    adoptAnswer = "ADOPT_OK"
    // A dir/NFS storage's path is arbitrary and comes from the storage config.
    vi.mocked(pveFetch).mockImplementation((async (conn: unknown, path: string, init?: { method?: string }) => {
      if (path.startsWith("/storage/")) return { type: "nfs", path: "/mnt/pve/nfs-vmstore" }
      return pveRouter(conn, path, init)
    }) as any)

    await runPipelineToEnd("v2v-it-adopt", makeConfig())

    expect(prisma.row.status).toBe("completed")
    // virt-v2v was pointed at the staging dir ON the storage and asked for qcow2
    expect(v2vLaunches).toHaveLength(1)
    expect(v2vLaunches[0]).toContain("-of qcow2")
    expect(v2vLaunches[0]).toContain("-os '/mnt/pve/nfs-vmstore/proxcenter-v2v/v2v-it-adopt'")
    // the whole point: the disk is never copied a second time
    const commands = sshCommands()
    expect(commands.some(c => c.startsWith("qm disk import "))).toBe(false)
    // the rename targeted the storage's own images/<vmid> directory
    const adoptCmd = commands.find(c => c.includes("echo ADOPT_OK")) || ""
    expect(adoptCmd).toContain("mkdir -p '/mnt/pve/nfs-vmstore/images/120'")
    expect(adoptCmd).toContain(
      "mv -n '/mnt/pve/nfs-vmstore/proxcenter-v2v/v2v-it-adopt/testvm-sda' '/mnt/pve/nfs-vmstore/images/120/vm-120-disk-0.qcow2'",
    )
    // the adopted volume is what got attached
    const attach = vi.mocked(pveSetVmConfig).mock.calls.find(c => c[3].has("scsi0"))
    expect(attach?.[3].get("scsi0")).toBe("local:120/vm-120-disk-0.qcow2,discard=on,iothread=1")
    // both the staging dir on the storage AND the temp dir are cleaned up
    expect(commands).toContain("rm -rf '/mnt/pve/nfs-vmstore/proxcenter-v2v/v2v-it-adopt'")
    expect(commands).toContain("rm -rf '/tmp/v2v-v2v-it-adopt'")
  })

  it("falls back to qm disk import when the rename is refused, and still completes", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    // adoptAnswer stays "": the rename is refused, as on a cross-filesystem move

    await runPipelineToEnd("v2v-it-fallback", makeConfig())

    expect(prisma.row.status).toBe("completed")
    // direct-write mode was still on (dir storage, path fallback /var/lib/vz)
    expect(v2vLaunches[0]).toContain("-of qcow2")
    expect(v2vLaunches[0]).toContain("-os '/var/lib/vz/proxcenter-v2v/v2v-it-fallback'")
    // the fallback is the converting import, fed with the staged qcow2
    const importCmd = sshCommands().find(c => c.startsWith("qm disk import ")) || ""
    expect(importCmd).toContain(
      "qm disk import 120 '/var/lib/vz/proxcenter-v2v/v2v-it-fallback/testvm-sda' 'local' --format qcow2",
    )
    expect(messages().some(m => m.includes("falling back to qm disk import"))).toBe(true)
    const attach = vi.mocked(pveSetVmConfig).mock.calls.find(c => c[3].has("scsi0"))
    expect(attach?.[3].get("scsi0")).toBe("local:120/vm-120-disk-0.qcow2,discard=on,iothread=1")
  })

  it("keeps the legacy temp staging when the storage is not reported active", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    // dead NFS mount: writing "onto the storage" would land under the mountpoint
    vi.mocked(pveFetch).mockImplementation((async (conn: unknown, path: string, init?: { method?: string }) => {
      if (/\/storage\/.+\/status$/.test(path)) return { active: 0 }
      return pveRouter(conn, path, init)
    }) as any)

    await runPipelineToEnd("v2v-it-inactive", makeConfig())

    expect(prisma.row.status).toBe("completed")
    // no direct write: raw conversion into the temp dir
    expect(v2vLaunches[0]).toContain("-of raw ")
    expect(v2vLaunches[0]).toContain("-os '/tmp/v2v-v2v-it-inactive'")
    // and the disk reaches the storage through the converting import
    const importCmd = sshCommands().find(c => c.startsWith("qm disk import ")) || ""
    expect(importCmd).toContain("qm disk import 120 '/tmp/v2v-v2v-it-inactive/testvm-sda.raw' 'local' --format qcow2")
  })
})

describe("runV2vMigrationPipeline per-disk target storage (#317, lot 2)", () => {
  const sshCommands = () => vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
  /** Every `slot=volid` the pipeline attached through the VM config API. */
  const attachedSlots = () =>
    Object.fromEntries(vi.mocked(pveSetVmConfig).mock.calls.flatMap(c => [...c[3].entries()])) as Record<string, string>

  /** SOAP inspection of a source VM with `n` disks of 1 GiB, the size the qemu-img info stub reports. */
  function vmwareSource(n: number) {
    return {
      name: "testvm", guestOS: "Ubuntu Linux (64-bit)", guestId: "ubuntu64Guest", numCPU: 2, numCoresPerSocket: 1, sockets: 2,
      memoryMB: 2048, firmware: "bios", uuid: "u", vmxVersion: "vmx-19", vmPathName: "[ds1] testvm/testvm.vmx",
      powerState: "poweredOff", committed: 0, snapshotCount: 0, hasVtpm: false, nics: [],
      disks: Array.from({ length: n }, (_, i) => ({
        label: `Hard disk ${i + 1}`, fileName: `[ds1] testvm/d${i}.vmdk`, capacityBytes: 1073741824,
        thinProvisioned: true, datastoreName: "ds1", relativePath: `testvm/d${i}.vmdk`,
      })),
    }
  }

  /** A second storage, block (LVM-thin), next to the file-based default "local". */
  async function withThinStorage(conn: unknown, path: string, init?: { method?: string }) {
    if (path === "/storage/thin") return { type: "lvmthin" }
    return pveRouter(conn, path, init)
  }

  function vcenterConfig(overrides: Partial<V2vMigrationConfig> = {}): V2vMigrationConfig {
    return makeConfig({ sourceType: "vcenter", diskPaths: undefined, migrationType: "cold", ...overrides })
  }

  const VCENTER_CONN = { baseUrl: "https://vcsa.local", apiTokenEnc: "enc", insecureTLS: true, hypervShareName: null }

  it("imports each disk of a vCenter VM onto its own storage: boot disk on the default, data disk on a block storage", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\n"
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(2) as any)
    vi.mocked(pveFetch).mockImplementation(withThinStorage as any)

    await runPipelineToEnd("v2v-it-perdisk", vcenterConfig({ disks: [{ index: 1, targetStorage: "thin" }] }))

    expect(prisma.row.status).toBe("completed")
    const logs = messages()
    expect(logs).toContain("Per-disk choices: storage disk 1->local, disk 2->thin")
    // the extra storage was resolved up front, before the download and the conversion
    const pvePaths = vi.mocked(pveFetch).mock.calls.map(c => String(c[1]))
    expect(pvePaths.indexOf("/storage/thin")).toBeLessThan(pvePaths.indexOf("/cluster/nextid"))
    const commands = sshCommands()
    // disk 1: file-based default storage, converting import (the rename stub refuses)
    expect(commands.some(c => c.startsWith("qm disk import 120 ") && c.includes("testvm-sda") && c.includes("'local'"))).toBe(true)
    // disk 2: raw volume allocated on the block storage and written there, never imported as a file
    expect(commands).toContain("pvesm alloc 'thin' 120 'vm-120-disk-1' 1048576 --format raw 2>&1")
    expect(commands.some(c => c.startsWith("qemu-img convert ") && c.includes("testvm-sdb") && c.includes("/dev/thin/vm-120-disk-1"))).toBe(true)
    expect(commands.some(c => c.startsWith("qm disk import ") && c.includes("testvm-sdb"))).toBe(false)
    expect(logs.some(m => m.includes('[Disk 2/2] Adding testvm-sdb to storage "thin"'))).toBe(true)
    // attached in order, each from its own storage
    const attached = attachedSlots()
    expect(attached.scsi0).toBe("local:120/vm-120-disk-0.qcow2,discard=on,iothread=1")
    expect(attached.scsi1).toBe("thin:vm-120-disk-1,discard=on,iothread=1")
    expect(attached.boot).toBe("order=scsi0")
  })

  it("writes a raw conversion to a block storage as raw, whatever the disk holds", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\n"
    vi.mocked(pveFetch).mockImplementation(withThinStorage as any)

    await runPipelineToEnd("v2v-it-rawblock", makeConfig({ targetStorage: "thin" }))

    expect(prisma.row.status).toBe("completed")
    expect(v2vLaunches[0]).toContain("-of raw ")
    const commands = sshCommands()
    expect(commands).toContain("qemu-img convert -n -p -S 4K -f raw -O raw '/tmp/v2v-v2v-it-rawblock/testvm-sda' '/dev/thin/vm-120-disk-0' 2>&1")
    expect(commands.filter(c => c.startsWith("qemu-img ")).every(c => c.includes(" -f raw "))).toBe(true)
  })

  // Discussion 1657: a 5 TB copy outlasts eight hours, and moves by whole
  // hours between two lines of the virt-v2v log.
  describe("while virt-v2v copies for hours", () => {
    /** virt-v2v runs for `hours`, one per poll, with an unchanged log; `written` answers du. */
    function longCopy(hours: number, written: (poll: number) => number) {
      let polls = 0
      queueV2vRuns([{ exit: 0, log: "[ 136.0] Copying disk 1/1\n" }])
      vi.mocked(executeSSH).mockImplementation((async (connId: string, host: string, command: string) => {
        if (command.startsWith("cat ") && command.includes("/v2v.exit") && polls < hours) {
          polls++
          vi.setSystemTime(Date.now() + 3_600_000)
          return ok("RUNNING")
        }
        // The apparent size of a sparse output is final from the start.
        if (command.startsWith("du -sb ")) return ok("5497558138880")
        if (command.startsWith("du -s --block-size=1 ")) return ok(String(written(polls)))
        return sshRouter(connId, host, command)
      }) as any)
    }
    const run = async (jobId: string, capacityBytes: number) => {
      prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
      const vm = vmwareSource(1)
      vm.disks[0].capacityBytes = capacityBytes
      vi.mocked(parseVmConfig).mockReturnValue(vm as any)
      await runPipelineToEnd(jobId, vcenterConfig())
    }

    it("does not take a sparse output that is still being written for a stall", { timeout: 15000 }, async () => {
      longCopy(3, poll => poll * 1e9)
      await run("v2v-it-long-sparse", 1073741824)
      expect(prisma.row.error ?? null).toBeNull()
    })

    it("stops a small VM after eight hours", { timeout: 15000 }, async () => {
      longCopy(12, poll => poll * 1e9)
      await run("v2v-it-long-small", 1073741824)
      expect(String(prisma.row.error)).toContain("exceeded global timeout")
    })

    it("waits longer for a 5 TB one", { timeout: 15000 }, async () => {
      longCopy(12, poll => poll * 1e9)
      await run("v2v-it-long-5tb", 5 * 1024 ** 4)
      expect(String(prisma.row.error ?? "")).not.toMatch(/timeout|stalled/)
    })
  })

  // Written zeros are allocated on LVM-thin: a mostly empty disk would fill the pool.
  it("skips the zeros of a disk copied to a thin volume that already reads as zero", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\n"
    vi.mocked(pveFetch).mockImplementation(withThinStorage as any)
    vi.mocked(executeSSH).mockImplementation((async (connId: string, host: string, command: string) =>
      command.startsWith("lvs --noheadings -o zero ") ? ok("  zero\n") : sshRouter(connId, host, command)) as any)

    await runPipelineToEnd("v2v-it-thinzero", makeConfig({ targetStorage: "thin" }))

    expect(prisma.row.status).toBe("completed")
    expect(sshCommands()).toContain("qemu-img convert -n --target-is-zero -p -S 4K -f raw -O raw '/tmp/v2v-v2v-it-thinzero/testvm-sda' '/dev/thin/vm-120-disk-0' 2>&1")
  })

  it("describes a Hyper-V VM with VHDX and VHD disks in a domain XML, each with its format", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\n"
    vi.mocked(executeSSH).mockImplementation(((...a: any[]) => /^test -f '\/mnt\/hyperv/.test(String(a[2])) ? Promise.resolve({ success: true, output: "/mnt/hyperv\n/mnt/hyperv/a.vhdx" }) : (sshRouter as any)(...a)) as any)

    await runPipelineToEnd("v2v-it-mixed", makeConfig({ diskPaths: ["/mnt/hyperv/a.vhdx", "/mnt/hyperv/b.vhd"] }))

    expect(prisma.row.error ?? null).toBeNull()
    const xml = sshCommands().find(c => c.startsWith("printf '%s' ") && c.includes("<domain"))!
    expect(xml).toMatch(/type='?.*vhdx[^]*a\.vhdx[^]*vpc[^]*b\.vhd/)
    expect(v2vLaunches[0]).toContain("virt-v2v -i libvirtxml ")
  })

  it("skips an excluded disk: its file is neither imported nor attached, and the next disk takes the next slot", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\ntestvm-sdc\n"
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(3) as any)

    await runPipelineToEnd("v2v-it-exclude", vcenterConfig({ disks: [{ index: 1, exclude: true }] }))

    expect(prisma.row.status).toBe("completed")
    const logs = messages()
    expect(logs).toContain("Per-disk choices: excluded disk 2")
    expect(logs.some(m => m.includes("[Disk 2/3] Excluded in the migration options: testvm-sdb is not imported"))).toBe(true)
    const commands = sshCommands()
    // all three disks were still converted (virt-v2v cannot skip one)...
    expect(runVcenterNfcExport).toHaveBeenCalledTimes(1)
    expect(commands.some(c => c.startsWith("qm disk import ") && c.includes("testvm-sdb"))).toBe(false)
    expect(commands.some(c => c.includes("echo ADOPT_OK") && c.includes("testvm-sdb"))).toBe(false)
    // ...but only the kept ones were imported, in source order, without a slot gap
    const imported = commands.filter(c => c.startsWith("qm disk import ")).map(c => /testvm-sd[a-z]/.exec(c)?.[0])
    expect(imported).toEqual(["testvm-sda", "testvm-sdc"])
    const attached = attachedSlots()
    expect(attached.scsi0).toBeDefined()
    expect(attached.scsi1).toBeDefined()
    expect(attached.scsi2).toBeUndefined()
    expect(logs.some(m => m.includes("Disk 3 imported and attached as scsi1"))).toBe(true)
    // the excluded file leaves with the output directory
    expect(commands).toContain("rm -rf '/var/lib/vz/proxcenter-v2v/v2v-it-exclude'")
  })

  it("fails before importing anything when the converted disks do not match the source disk list", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\ntestvm-sdc\n" // one more file than the inspected VM has disks
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(2) as any)
    vi.mocked(pveFetch).mockImplementation(withThinStorage as any)

    await runPipelineToEnd("v2v-it-mismatch", vcenterConfig({ disks: [{ index: 1, targetStorage: "thin" }] }))

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain("the source VM has 2 disk(s) but virt-v2v produced 3 disk file(s)")
    const commands = sshCommands()
    expect(commands.some(c => c.startsWith("qm disk import ") || c.startsWith("pvesm alloc ") || c.startsWith("qemu-img convert "))).toBe(false)
    const diskAttach = vi.mocked(pveSetVmConfig).mock.calls.some(c => [...c[3].keys()].some(k => /^(scsi|sata|virtio)\d+$/.test(k)))
    expect(diskAttach).toBe(false)
    // the shell VM created before the import is cleaned up as for any failure after the create
    expect(destroyPveVm).toHaveBeenCalledWith(expect.objectContaining({ id: "conn-target" }), "pve1", 120)
  })

  it("fails up front when a chosen storage is unknown to the cluster, before any download", { timeout: 15000 }, async () => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(2) as any)
    vi.mocked(pveFetch).mockImplementation((async (conn: unknown, path: string, init?: { method?: string }) => {
      if (path === "/storage/gone") throw new Error("500 storage 'gone' does not exist")
      return pveRouter(conn, path, init)
    }) as any)

    await runPipelineToEnd("v2v-it-badstorage", vcenterConfig({ disks: [{ index: 1, targetStorage: "gone" }] }))

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain('Target storage "gone" chosen for a disk in the migration options is not known to the cluster')
    expect(runVcenterNfcExport).not.toHaveBeenCalled()
    expect(v2vLaunches).toHaveLength(0)
  })

  it("keeps today's import without per-disk choices: every disk on the default storage, slots in order", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\n"

    await runPipelineToEnd("v2v-it-default", makeConfig())

    expect(prisma.row.status).toBe("completed")
    expect(sshCommands().filter(c => c.startsWith("qm disk import "))).toEqual([
      "qm disk import 120 '/var/lib/vz/proxcenter-v2v/v2v-it-default/testvm-sda' 'local' --format qcow2 2>&1",
      "qm disk import 120 '/var/lib/vz/proxcenter-v2v/v2v-it-default/testvm-sdb' 'local' --format qcow2 2>&1",
    ])
    const attached = attachedSlots()
    expect(attached.scsi0).toBe("local:120/vm-120-disk-0.qcow2,discard=on,iothread=1")
    expect(attached.scsi1).toBe("local:120/vm-120-disk-0.qcow2,discard=on,iothread=1")
    expect(messages().some(m => m.startsWith("Per-disk choices"))).toBe(false)
    expect(soapLogin).not.toHaveBeenCalled()
  })

  it("reads the source disk list from the ESXi host on the esxi-direct path and honours the choices", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\n"
    prisma.connection.findUnique.mockResolvedValue({
      baseUrl: "https://esxi.local", apiTokenEnc: "enc", insecureTLS: true, hypervShareName: null,
      sshEnabled: true, sshUser: "root", sshPort: 22, sshKeyEnc: "enc-key", sshPassEnc: null, sshAuthMethod: "key",
    } as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(2) as any)
    vi.mocked(pveFetch).mockImplementation(withThinStorage as any)

    await runPipelineToEnd("v2v-it-esxi", makeConfig({
      sourceType: "esxi-direct", diskPaths: undefined, migrationType: "cold",
      vmxPath: "/vmfs/volumes/ds1/testvm/testvm.vmx", esxiHost: "esxi.local",
      disks: [{ index: 1, targetStorage: "thin" }],
    }))

    expect(prisma.row.status).toBe("completed")
    // the lookup the dispatcher made, repeated here because the pipeline never had the list
    expect(soapLogin).toHaveBeenCalledWith("https://esxi.local", "root", "pw", true)
    expect(soapLogout).toHaveBeenCalledTimes(1)
    expect(runVcenterNfcExport).not.toHaveBeenCalled()
    expect(v2vLaunches[0]).toContain("-i vmx -it ssh")
    expect(messages()).toContain("Per-disk choices: storage disk 1->local, disk 2->thin")
    expect(sshCommands()).toContain("pvesm alloc 'thin' 120 'vm-120-disk-1' 1048576 --format raw 2>&1")
    expect(attachedSlots().scsi1).toBe("thin:vm-120-disk-1,discard=on,iothread=1")
  })

  it("checks the ESXi host key against the confirmed one: per-job file, ssh config and libssh's known_hosts, no keyscan", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\n"
    prisma.connection.findUnique.mockResolvedValue({
      baseUrl: "https://esxi.local", apiTokenEnc: "enc", insecureTLS: true, hypervShareName: null,
      sshEnabled: true, sshUser: "root", sshPort: 22, sshKeyEnc: "enc-key", sshPassEnc: null, sshAuthMethod: "key",
    } as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(1) as any)

    await runPipelineToEnd("v2v-it-esxi-hk", makeConfig({
      sourceType: "esxi-direct", diskPaths: undefined, migrationType: "cold",
      vmxPath: "/vmfs/volumes/ds1/testvm/testvm.vmx", esxiHost: "esxi.local",
    }))

    expect(prisma.row.status).toBe("completed")
    const calls = vi.mocked(executeSSH).mock.calls
    const commands = calls.map(c => String(c[2]))
    const stageKh = commands.findIndex(c => /^umask 077; cat > '[^']*\/v2v-home-v2v-it-esxi-hk\/\.ssh\/known_hosts'$/.test(c))
    const keyWrite = commands.findIndex(c => c.includes("/.ssh/id_rsa'") && c.startsWith("printf"))
    expect(stageKh).toBeGreaterThanOrEqual(0)
    expect(keyWrite).toBeGreaterThan(stageKh)
    expect((calls[stageKh][4] as any).stdin).toBe("10.0.0.5 ecdsa-sha2-nistp256 AAAAtest\n")
    expect(commands.some(c => c.includes("StrictHostKeyChecking=no") || c.includes("UserKnownHostsFile=/dev/null"))).toBe(false)
    const sshConfig = commands.find(c => c.includes("IdentitiesOnly yes")) || ""
    expect(sshConfig).toContain("StrictHostKeyChecking yes")
    expect(sshConfig).not.toContain("/dev/null")
    expect(commands.some(c => c.includes("ssh-keyscan"))).toBe(false)
    const seed = calls.find(c => String(c[2]) === "umask 077; cat >> /root/.ssh/known_hosts")
    expect((seed?.[4] as any)?.stdin).toBe("10.0.0.5 ecdsa-sha2-nistp256 AAAAtest\n")
    // the old entry of the host is dropped before, and the seeded one at the end
    // of the successful run, with the per-job HOME holding the key
    expect(commands.filter(c => c === "ssh-keygen -R 'esxi.local' -f /root/.ssh/known_hosts")).toHaveLength(2)
    expect(commands.some(c => /^rm -rf '[^']*\/v2v-home-v2v-it-esxi-hk'$/.test(c))).toBe(true)
  })

  it("stops an esxi-direct run before the ESXi key or password moves when another host answers", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    prisma.connection.findUnique.mockResolvedValue({
      baseUrl: "https://esxi.local", apiTokenEnc: "enc", insecureTLS: true, hypervShareName: null,
      sshEnabled: true, sshUser: "root", sshPort: 22, sshKeyEnc: "enc-key", sshPassEnc: null, sshAuthMethod: "key",
    } as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(1) as any)
    const route = vi.mocked(executeSSH).getMockImplementation()!
    vi.mocked(executeSSH).mockImplementation(((...a: any[]) => String(a[2]).startsWith("ssh -i /dev/null ")
      ? Promise.resolve({ success: false, error: "Exit code 255", output: "Host key verification failed." })
      : (route as any)(...a)) as any)

    await runPipelineToEnd("v2v-it-esxi-impostor", makeConfig({
      sourceType: "esxi-direct", diskPaths: undefined, migrationType: "cold",
      vmxPath: "/vmfs/volumes/ds1/testvm/testvm.vmx", esxiHost: "esxi.local",
    }))

    expect(prisma.row.status).toBe("failed")
    expect(JSON.stringify(prisma.row)).toMatch(/esxi\.local:22 presented an SSH host key that is not the one confirmed/)
    const commands = vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
    expect(commands.some(c => c.includes("/.ssh/id_rsa'") && c.startsWith("printf"))).toBe(false)
    expect(commands.some(c => c.includes("virt-v2v -v"))).toBe(false)
  })

  it("stops an esxi-direct run before anything is staged when the ESXi host key is not confirmed", { timeout: 15000 }, async () => {
    const saved = esxiTrust.value
    esxiTrust.value = { lines: [], keyTypes: [], sha256Hex: [] }
    prisma.connection.findUnique.mockResolvedValue({
      baseUrl: "https://esxi.local", apiTokenEnc: "enc", insecureTLS: true, hypervShareName: null,
      sshEnabled: true, sshUser: "root", sshPort: 22, sshKeyEnc: null, sshPassEnc: "enc-pw", sshAuthMethod: "password",
    } as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(1) as any)
    try {
      await runPipelineToEnd("v2v-it-esxi-none", makeConfig({
        sourceType: "esxi-direct", diskPaths: undefined, migrationType: "cold",
        vmxPath: "/vmfs/volumes/ds1/testvm/testvm.vmx", esxiHost: "esxi.local",
      }))
    } finally {
      esxiTrust.value = saved
    }

    expect(prisma.row.status).toBe("failed")
    expect(JSON.stringify(prisma.row)).toMatch(/SSH host key of the ESXi host esxi\.local:22 is not confirmed/)
    const commands = vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
    expect(commands.some(c => c.includes("sshpass") || c.includes("ssh-keygen -t rsa") || c.includes("/.ssh/known_hosts"))).toBe(false)
  })

  it("says why no operating system was found, from the disks downloaded over NFC (#1602)", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 1, log: PLAIN_FAILURE_LOG }])
    probeReport = LOOKALIKE_PROBE
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(1) as any)

    await runPipelineToEnd("v2v-it-noroot-nfc", vcenterConfig())

    expect(prisma.row.status).toBe("failed")
    expect(probeLaunches).toHaveLength(1)
    expect(probeLaunches[0]).toContain("guestfish --listen --ro --format=vmdk -a ")
    expect(probeLaunches[0]).toContain("/v2v-v2v-it-noroot-nfc/disk-0.vmdk")
    expect(messages()).toContain(LOOKALIKE_DIAGNOSIS)
    expect(String(prisma.row.error)).toContain(`Hint: ${LOOKALIKE_DIAGNOSIS}`)
  })

  describe("a full system drive inside the VM (discussion 1657)", () => {
    const FULL = "the system drive inside the source VM (C: on Windows, / on Linux) is nearly full: 20.0 MB free, and the conversion needs at least 100 MB there"
    const ADVICE = "Free up a few GB there in the source VM, or extend that drive, shut the VM down cleanly, then migrate again. The Proxmox storages and the temporary storage are not the cause"
    const windowsWith = (freeMb: number) => `type windows\nmount /dev/sda2: /\nvfs bsize: 4096\nvfs bfree: ${freeMb * 256}\nend`

    beforeEach(() => {
      prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
      vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(2) as any)
      diskListing = "testvm-sda\ntestvm-sdb\n"
      // The real export hands over each disk as it lands, then returns them all.
      vi.mocked(runVcenterNfcExport).mockImplementation(async p => {
        const total = p.sourceVmwareConfig!.disks.length
        const paths = Array.from({ length: total }, (_, i) => `${p.outputDir}/disk-${i}.vmdk`)
        for (const [index, path] of paths.entries()) await p.onDiskReady?.({ index, total, path })
        return paths
      })
    })

    it("stops as soon as the system disk is there, without waiting for the others", { timeout: 15000 }, async () => {
      spaceReport = windowsWith(20)

      await runPipelineToEnd("v2v-it-space-low", vcenterConfig())

      expect(prisma.row.status).toBe("failed")
      expect(prisma.row.error).toBe(`Stopped without waiting for the other disks: ${FULL}. ${ADVICE}`)
      expect(spaceLaunches).toHaveLength(1)
      expect(spaceLaunches[0]).toContain("/disk-0.vmdk")
      expect(v2vLaunches).toHaveLength(0)
    })

    describe("known before the download, from VMware Tools", () => {
      const reported = (freeMb: number) => vi.mocked(parseVmConfig).mockReturnValue({ ...(vmwareSource(2) as any), guestDisks: [{ path: "C:\\", freeBytes: freeMb * 1048576 }] })

      it("stops before anything is downloaded", { timeout: 15000 }, async () => {
        reported(20)
        await runPipelineToEnd("v2v-it-space-tools-low", vcenterConfig())

        expect(prisma.row.status).toBe("failed")
        expect(prisma.row.error).toBe("Nothing was copied. According to VMware Tools, the drive C: inside the source VM is nearly full: 20.0 MB free, and the conversion needs at least 100 MB there. Free up a few GB there in the source VM, or extend that drive, leave the VM running a few minutes so that VMware Tools report it, shut it down cleanly, then migrate again. The Proxmox storages and the temporary storage are not the cause")
        expect(vi.mocked(runVcenterNfcExport)).not.toHaveBeenCalled()
      })

      it("does not probe the first disk again when Tools gave the figure", { timeout: 15000 }, async () => {
        queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
        reported(2048)
        await runPipelineToEnd("v2v-it-space-tools-ok", vcenterConfig())

        expect(prisma.row.status).toBe("completed")
        expect(spaceLaunches).toHaveLength(0)
      })

      it("goes on with a warning on Linux, and lets the first disk settle it", { timeout: 15000 }, async () => {
        vi.mocked(parseVmConfig).mockReturnValue({ ...(vmwareSource(2) as any), guestDisks: [{ path: "/", freeBytes: 5 * 1048576 }] })
        spaceReport = "type linux\nmount /dev/sda1: /\nvfs bsize: 4096\nvfs bfree: 256000\nend"
        queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
        await runPipelineToEnd("v2v-it-space-tools-linux", vcenterConfig())

        expect(prisma.row.status).toBe("completed")
        expect(messages()).toContain("According to VMware Tools, 5.0 MB are available on / inside the source VM, and the conversion needs at least 50 MB there. The figure leaves out the space reserved for root, so the conversion may still accept the guest")
        expect(spaceLaunches).toHaveLength(1)
      })

      it("stops a direct ESXi run the same way, before anything is staged", { timeout: 15000 }, async () => {
        await runPipelineToEnd("v2v-it-space-esxi-low", makeConfig({
          sourceType: "esxi-direct", diskPaths: undefined, migrationType: "cold", vmxPath: "/vmfs/volumes/ds1/testvm/testvm.vmx", esxiHost: "esxi.local",
          guestDisks: [{ path: "C:\\", freeBytes: 20 * 1048576 }],
        }))

        expect(String(prisma.row.error)).toContain("Nothing was copied. According to VMware Tools, the drive C: inside the source VM is nearly full")
        expect(v2vLaunches).toHaveLength(0)
      })

      it("does not matter without a conversion", { timeout: 15000 }, async () => {
        reported(20)
        await runPipelineToEnd("v2v-it-space-tools-noconv", vcenterConfig({ convertGuest: false }))

        expect(vi.mocked(runVcenterNfcExport)).toHaveBeenCalled()
      })
    })

    it("goes on when there is room, and looks at the system disk only", { timeout: 15000 }, async () => {
      queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
      spaceReport = windowsWith(2048)

      await runPipelineToEnd("v2v-it-space-ok", vcenterConfig())

      expect(prisma.row.status).toBe("completed")
      expect(spaceLaunches).toHaveLength(1)
      expect(messages()).toContain("Free space on the guest's system drive checked: 2.0 GB, enough for the conversion")
    })

    it("goes on when the probe cannot tell: virt-v2v checks it again", { timeout: 15000 }, async () => {
      queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
      spaceReport = "none"

      await runPipelineToEnd("v2v-it-space-none", vcenterConfig())

      expect(prisma.row.status).toBe("completed")
      expect(messages()).toContain("The free space inside the guest could not be read from its first disk; virt-v2v checks it before the conversion")
    })

    it("does not probe when nothing is left to save, when the root is pinned, or without a conversion", { timeout: 45000 }, async () => {
      spaceReport = windowsWith(20)
      queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }, { exit: 0, log: SUCCESS_LOG }])
      await runPipelineToEnd("v2v-it-space-root", vcenterConfig({ v2vRoot: "/dev/sdb1" }))
      await runPipelineToEnd("v2v-it-space-noconv", vcenterConfig({ convertGuest: false }))
      vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(1) as any)
      await runPipelineToEnd("v2v-it-space-single", vcenterConfig())

      expect(spaceLaunches).toHaveLength(0)
    })

    it("never opens a downloaded disk that names another file", { timeout: 15000 }, async () => {
      vmdkInfo = { "backing-filename": "/etc/shadow" }

      await runPipelineToEnd("v2v-it-space-foreign", vcenterConfig())

      expect(prisma.row.status).toBe("failed")
      expect(String(prisma.row.error)).toContain("cannot be read, or names another file")
      expect(spaceLaunches).toHaveLength(0)
    })

    it("explains virt-v2v's own refusal", { timeout: 15000 }, async () => {
      spaceReport = "none"
      queueV2vRuns([{ exit: 1, log: "virt-v2v: error: not enough free space for conversion on filesystem ‘/’.  20.0 MB free < 100 MB needed\n" }])

      await runPipelineToEnd("v2v-it-space-v2v", vcenterConfig())

      expect(prisma.row.status).toBe("failed")
      expect(String(prisma.row.error)).toContain(`Hint: ${FULL}. ${ADVICE}`)
    })
  })

  it("only points to the warm path when virt-v2v read the disks from the source (#1602)", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 1, log: PLAIN_FAILURE_LOG }])
    prisma.connection.findUnique.mockResolvedValue({
      baseUrl: "https://esxi.local", apiTokenEnc: "enc", insecureTLS: true, hypervShareName: null,
      sshEnabled: true, sshUser: "root", sshPort: 22, sshKeyEnc: "enc-key", sshPassEnc: null, sshAuthMethod: "key",
    } as any)
    vi.mocked(parseVmConfig).mockReturnValue(vmwareSource(1) as any)

    await runPipelineToEnd("v2v-it-noroot-esxi", makeConfig({
      sourceType: "esxi-direct", diskPaths: undefined, migrationType: "cold",
      vmxPath: "/vmfs/volumes/ds1/testvm/testvm.vmx", esxiHost: "esxi.local",
    }))

    expect(prisma.row.status).toBe("failed")
    expect(probeLaunches).toHaveLength(0)
    expect(String(prisma.row.error)).toContain("ProxCenter only examines disks copied to the node")
  })
})

describe("runV2vMigrationPipeline Windows data disks (lab 22/10)", () => {
  const WINDOWS_LOG = SUCCESS_LOG.replace("Converting Ubuntu 22.04 to run on KVM", "Converting Windows Server 2025 Standard Evaluation to run on KVM")
  const customizeRuns = () => vi.mocked(executeSSH).mock.calls.map(c => String(c[2])).filter(c => c.includes("virt-customize --no-network"))

  it("has the data disks of a Windows brought online at first boot, its files kept out of the output dir", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: WINDOWS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\ntestvm-sdc\n"

    await runPipelineToEnd("v2v-it-online-disks", makeConfig())

    expect(prisma.row.status).toBe("completed")
    const [run] = customizeRuns()
    expect(run).toMatch(/ --format qcow2 -a '[^']*\/testvm-sda' --mkdir /)
    // Phase 6 attaches whatever lies in the output dir: the script is not there.
    const outputDir = /-a '([^']*)\/testvm-sda'/.exec(run)?.[1]
    expect(run).not.toContain(`${outputDir}/online-disks`)
    expect(run).toMatch(/rm -f '[^']*online-disks-v2v-it-online-disks\.ps1'/)
    expect(vi.mocked(executeSSH).mock.calls.find(c => String(c[2]).includes("virt-customize --no-network"))?.[3]).toBe(10 * 60 * 1000)
    expect(messages()).toContain("Guest disks: Windows keeps the disks it finds on a new controller offline, so the 2 data disks are brought online at the first boot")
  })

  it("warns with the way out when the script cannot be scheduled, and still completes", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: WINDOWS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\n"
    onlineDisksAnswer = null

    await runPipelineToEnd("v2v-it-online-disks-ko", makeConfig())

    expect(prisma.row.status).toBe("completed")
    expect(messages()).toContain("Guest disks: the data disks could not be set to come online at the first boot (virt-customize: error: no operating systems were found); Windows keeps the disks it finds on a new controller offline, bring them online in Disk Management")
  })

  it("leaves a single-disk Windows and a Linux guest alone", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: WINDOWS_LOG }])
    await runPipelineToEnd("v2v-it-online-disks-one", makeConfig())
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    diskListing = "testvm-sda\ntestvm-sdb\n"
    await runPipelineToEnd("v2v-it-online-disks-linux", makeConfig())

    expect(customizeRuns()).toHaveLength(0)
    expect(messages().some(m => m.startsWith("Guest disks:"))).toBe(false)
  })
})

describe("runV2vMigrationPipeline Hyper-V disks (#1255)", () => {
  const ATTACHED = "/mnt/hyperv/TestVM01/Virtual Hard Disks/disk01.vhdx"
  let getVmCalls: any[][]
  let shareScans: string[]
  /** Where the job reads that disk. */
  const mountedAt = (jobId: string, path = ATTACHED) => path.replace("/mnt/hyperv/", `/mnt/hyperv-${jobId}/`)
  const commands = () => vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))

  /** Source connection with credentials, every path present on its share. */
  function hypervSource(getVM: (...args: any[]) => Promise<any>) {
    getVmCalls = []
    shareScans = []
    hypervFake.getVM = async (...args: any[]) => { getVmCalls.push(args); return getVM(...args) }
    prisma.connection.findUnique.mockResolvedValue({ baseUrl: "http://10.42.0.61", apiTokenEnc: "enc", hypervShareName: "VMs", insecureTLS: true } as any)
    vi.mocked(executeSSH).mockImplementation((async (connId: string, host: string, command: string) => {
      if (command.startsWith("test -f ")) {
        const path = unescapeSingleQuoted(command.slice("test -f ".length, command.indexOf(" && ")))
        return ok(`${path.split("/").slice(0, 3).join("/")}\n${path}`)
      }
      if (command.startsWith("find /mnt/hyperv")) { shareScans.push(command); return ok("/mnt/hyperv/OtherVM/other-data.vhdx") }
      return sshRouter(connId, host, command)
    }) as any)
  }

  const vmWithDisks = (diskMountPaths: string[]) => async () => ({ cpuCount: 2, memoryMB: 4096, diskPaths: diskMountPaths, diskMountPaths, generation: 2 })
  const config = (overrides: Partial<V2vMigrationConfig> = {}) => makeConfig({ sourceVmName: "TestVM01", diskPaths: undefined, ...overrides })

  it("migrates the disks attached to the VM when the job carries none (bulk), with no scan of the share", { timeout: 15000 }, async () => {
    hypervSource(vmWithDisks([ATTACHED]))
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])

    await runPipelineToEnd("v2v-it-hyperv-attached", config())

    expect(prisma.row.status).toBe("completed")
    expect(getVmCalls[0]).toEqual(["vm-1", { shareName: "VMs" }])
    expect(v2vLaunches).toHaveLength(1)
    expect(v2vLaunches[0]).toContain(mountedAt("v2v-it-hyperv-attached"))
    expect(v2vLaunches[0]).not.toContain("other-data.vhdx")
    expect(shareScans).toEqual([])
    expect(messages()).toContain(`Disks attached to the VM on the Hyper-V host: ${ATTACHED}`)
  })

  it("keeps the dialog's paths when the job carries some", { timeout: 15000 }, async () => {
    hypervSource(vmWithDisks(["/mnt/hyperv/elsewhere.vhdx"]))
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])

    await runPipelineToEnd("v2v-it-hyperv-dialog", config({ diskPaths: [ATTACHED] }))

    expect(prisma.row.status).toBe("completed")
    expect(v2vLaunches[0]).toContain(mountedAt("v2v-it-hyperv-dialog"))
    expect(v2vLaunches[0]).not.toContain("elsewhere.vhdx")
  })

  it("fails with the way out when WinRM cannot tell which disks are attached", { timeout: 15000 }, async () => {
    hypervSource(async () => { throw new Error("WinRM timeout") })

    await runPipelineToEnd("v2v-it-hyperv-nowinrm", config())

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain("Could not read the disks attached to this VM from the Hyper-V host over WinRM")
    expect(v2vLaunches).toHaveLength(0)
    expect(shareScans).toEqual([])
  })

  // Two jobs on a node, for two hosts: a shared mount point gave one the disks of the other.
  it("mounts the share for this job only, without following its links, and removes it", { timeout: 15000 }, async () => {
    for (const [jobId, exit] of [["v2v-it-hyperv-mount", 0], ["v2v-it-hyperv-mount-ko", 1]] as const) {
      vi.mocked(executeSSH).mockClear()
      hypervSource(vmWithDisks([ATTACHED]))
      queueV2vRuns([{ exit, log: SUCCESS_LOG }])

      await runPipelineToEnd(jobId, config())

      expect(prisma.row.status).toBe(exit === 0 ? "completed" : "failed")
      const root = `/mnt/hyperv-${jobId}`
      const mount = commands().find(c => c.includes("mount -t cifs"))!
      expect(mount.startsWith(`mkdir -p ${root} && mount -t cifs //'10.42.0.61'/'VMs' ${root} -o `)).toBe(true)
      expect(mount).toContain(`mount -o remount,bind,nosuid,nodev,noexec,nosymfollow ${root} `)
      expect(commands().filter(c => c.startsWith("umount "))).toEqual([`umount ${root} && rmdir ${root}`])
      expect(commands().some(c => /\/mnt\/hyperv(?!-)/.test(c))).toBe(false)
    }
  })

  it.each(["/mnt/hyperv/../../etc/a.vhdx", "/dev/pve/vm-100-disk-0", "/mnt/hyperv/a.qcow2"])("opens no %s", { timeout: 15000 }, async path => {
    hypervSource(vmWithDisks([ATTACHED]))
    await runPipelineToEnd("v2v-it-hyperv-path", config({ diskPaths: [path] }))
    expect(prisma.row.status).toBe("failed")
    expect(v2vLaunches).toHaveLength(0)

    // Also without credentials, where the share is not mounted by the job.
    prisma.connection.findUnique.mockResolvedValue({ baseUrl: "https://hyperv.local", apiTokenEnc: null, hypervShareName: null } as any)
    await runPipelineToEnd("v2v-it-hyperv-path2", config({ diskPaths: [path] }))
    expect(prisma.row.status).toBe("failed")
    expect(v2vLaunches).toHaveLength(0)
  })

  it("fails plainly when the VM has no disk attached", { timeout: 15000 }, async () => {
    hypervSource(vmWithDisks([]))

    await runPipelineToEnd("v2v-it-hyperv-nodisk", config())

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain('Hyper-V VM "TestVM01" has no virtual hard disk attached.')
    expect(v2vLaunches).toHaveLength(0)
  })
})

describe("runV2vMigrationPipeline stops the whole virt-v2v process group (roadmap#217)", () => {
  const sshCommands = () => vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
  const RUNNING_LOG = "[   1.5] Opening the source\n[ 136.0] Copying disk 1/1\n"

  it("launches virt-v2v as the leader of its own process group", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])

    await runPipelineToEnd("v2v-it-group", makeConfig())

    const launch = sshCommands().find(c => c.startsWith("nohup bash -c "))!
    expect(launch).toMatch(/^nohup bash -c 'exec setsid bash -c /)
    expect(v2vLaunches[0]).toMatch(/^export 'PROXCENTER_CONVERSION=[^']+'; stdbuf -oL virt-v2v /)
  })

  it("on cancel stops the group before the cleanup, and the job stays cancelled", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: null, log: RUNNING_LOG, cancelJobId: "v2v-it-cancel" }])

    await runPipelineToEnd("v2v-it-cancel", makeConfig())

    const commands = sshCommands()
    const stop = commands.indexOf(stopProcessGroupCommand("4242"))
    expect(stop).toBeGreaterThan(-1)
    // The bash wrapper alone used to be signalled: virt-v2v went on running.
    expect(commands).not.toContain("kill 4242 2>/dev/null")
    // virt-v2v is gone before its directory is removed under it.
    const rmOutput = commands.findIndex(c => /^rm -rf '[^']*\/v2v-v2v-it-cancel'$/.test(c))
    expect(rmOutput).toBeGreaterThan(stop)
    expect(prisma.row.status).toBe("cancelled")
  })

  it("stops the group when virt-v2v stalls", { timeout: 15000 }, async () => {
    const previous = process.env.V2V_STALL_TIMEOUT_MS
    process.env.V2V_STALL_TIMEOUT_MS = "30000"
    try {
      queueV2vRuns([{ exit: null, log: RUNNING_LOG }])

      await runPipelineToEnd("v2v-it-stall", makeConfig())

      expect(sshCommands()).toContain(stopProcessGroupCommand("4242"))
      expect(sshCommands().some(c => c.startsWith("kill -9 "))).toBe(false)
      expect(prisma.row.status).toBe("failed")
      expect(String(prisma.row.error)).toContain("stalled")
    } finally {
      if (previous === undefined) delete process.env.V2V_STALL_TIMEOUT_MS
      else process.env.V2V_STALL_TIMEOUT_MS = previous
    }
  })
  it("stops the group when virt-v2v runs past the global timeout", { timeout: 15000 }, async () => {
    const previous = process.env.V2V_GLOBAL_TIMEOUT_MS
    process.env.V2V_GLOBAL_TIMEOUT_MS = "20000"
    try {
      queueV2vRuns([{ exit: null, log: RUNNING_LOG }])

      await runPipelineToEnd("v2v-it-global", makeConfig())

      expect(sshCommands()).toContain(stopProcessGroupCommand("4242"))
      expect(sshCommands().some(c => c.startsWith("kill -9 "))).toBe(false)
      expect(prisma.row.status).toBe("failed")
    } finally {
      if (previous === undefined) delete process.env.V2V_GLOBAL_TIMEOUT_MS
      else process.env.V2V_GLOBAL_TIMEOUT_MS = previous
    }
  })
})

describe("runV2vMigrationPipeline Nutanix download stop (roadmap#217)", () => {
  it("downloads the disks of the VM whatever paths the request carries", { timeout: 15000 }, async () => {
    prisma.connection.findUnique.mockResolvedValue({ baseUrl: "https://prism.example:9440", apiTokenEnc: "enc", insecureTLS: true } as any)
    queueV2vRuns([{ exit: 1, log: "" }])

    await runPipelineToEnd("v2v-it-ntx-paths", makeConfig({ sourceType: "nutanix", diskPaths: ["/dev/pve/vm-100-disk-0"] }))

    const commands = vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
    expect(commands.some(c => c.includes("/nutanix-v2v-it-ntx-paths"))).toBe(true)
    expect(commands.some(c => c.includes("/dev/pve/vm-100-disk-0"))).toBe(false)
  })

  it("stops the curl download on cancel instead of leaving it writing into the removed directory", { timeout: 15000 }, async () => {
    const jobId = "v2v-it-ntx-cancel"
    nutanixFake.deleteImage.length = 0
    prisma.connection.findUnique.mockResolvedValue({ baseUrl: "https://prism.example:9440", apiTokenEnc: "enc", insecureTLS: true } as any)
    vi.mocked(executeSSH).mockImplementation(((...a: any[]) => {
      // The cancel arrives while the first download is polled.
      if (String(a[2]).startsWith("test -f ")) __setCancelledForTest(jobId, true)
      return (sshRouter as any)(...a)
    }) as any)

    await runPipelineToEnd(jobId, makeConfig({ sourceType: "nutanix", diskPaths: undefined }))

    const commands = vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
    const launch = commands.find(c => c.startsWith("nohup bash -c ") && c.includes("curl -K"))!
    expect(launch).toMatch(/^nohup bash -c 'exec setsid bash -c /)
    const stop = commands.indexOf(stopProcessGroupCommand("4242", 5))
    expect(stop).toBeGreaterThan(-1)
    const rmDownloads = commands.findIndex(c => /^rm -rf '[^']*\/nutanix-v2v-it-ntx-cancel'$/.test(c))
    expect(rmDownloads).toBeGreaterThan(stop)
    expect(nutanixFake.deleteImage).toEqual(["img-a"])
    expect(prisma.row.status).toBe("cancelled")
  })

  it.each([
    { name: "a full raw copy", size: 1073741824, info: null, input: "-if raw", file: "disk-0.raw" },
    { name: "a qcow2 that stands alone", size: 4096, info: '{"format":"qcow2"}', input: "-if qcow2", file: "disk-0.qcow2" },
    { name: "a qcow2 that names another file", size: 4096, info: '{"format":"qcow2","backing-filename":"/x"}', input: "-if raw", file: "disk-0.raw" },
  ])("gives virt-v2v the format of the file downloaded: $name", { timeout: 15000 }, async ({ size, info, input, file }) => {
    const jobId = `v2v-it-ntx-${file.slice(7)}-${size}-${info?.length ?? 0}`
    prisma.connection.findUnique.mockResolvedValue({ baseUrl: "https://prism.example:9440", apiTokenEnc: "enc", insecureTLS: true } as any)
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])
    vi.mocked(executeSSH).mockImplementation(((...a: any[]) => {
      const c = String(a[2])
      if (c.startsWith("test -f ")) return Promise.resolve({ success: true, output: "yes" })
      if (c.startsWith("stat -c '%s' ")) return Promise.resolve({ success: true, output: String(size) })
      if (c.startsWith("qemu-img info -f qcow2") && c.includes("disk-0.raw")) return Promise.resolve({ success: true, output: info ?? "" })

      return (sshRouter as any)(...a)
    }) as any)

    await runPipelineToEnd(jobId, makeConfig({ sourceType: "nutanix", diskPaths: undefined }))

    const launch = v2vLaunches.find(c => c.includes("virt-v2v "))
    expect(launch).toContain(`virt-v2v -i disk ${input} `)
    expect(launch).toContain(`/nutanix-${jobId}/${file}`)
  })

  it("stops the curl download when it stalls", { timeout: 15000 }, async () => {
    const jobId = "v2v-it-ntx-stall"
    nutanixFake.deleteImage.length = 0
    prisma.connection.findUnique.mockResolvedValue({ baseUrl: "https://prism.example:9440", apiTokenEnc: "enc", insecureTLS: true } as any)

    await runPipelineToEnd(jobId, makeConfig({ sourceType: "nutanix", diskPaths: undefined }))

    const commands = vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
    expect(commands).toContain(stopProcessGroupCommand("4242", 5))
    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain("download stalled")
  })
})

describe("runV2vMigrationPipeline with the guest conversion off (#1575)", () => {
  const sshCommands = () => vi.mocked(executeSSH).mock.calls.map(c => String(c[2]))
  const attachedSlots = () =>
    Object.fromEntries(vi.mocked(pveSetVmConfig).mock.calls.flatMap(c => [...c[3].entries()])) as Record<string, string>
  /** The body of the VM create call. */
  const createBody = () => {
    const call = vi.mocked(pveFetch).mock.calls.find(c => String(c[1]).endsWith("/qemu") && (c[2] as any)?.method === "POST")
    return (call?.[2] as any)?.body as URLSearchParams
  }
  const VCENTER_CONN = { baseUrl: "https://vcsa.local", apiTokenEnc: "enc", insecureTLS: true, hypervShareName: null }

  function source(os: "windows" | "linux", firmware: "bios" | "efi", disks = 1) {
    return {
      // 2 vCPUs laid out as 2 sockets of 1 core, like the lab's w22-i1000
      name: "w22", numCPU: 2, numCoresPerSocket: 1, sockets: 2, memoryMB: 4096, firmware, uuid: "u", vmxVersion: "vmx-19",
      vmPathName: "[ds1] w22/w22.vmx", powerState: "poweredOff", committed: 0, snapshotCount: 0, hasVtpm: false,
      ...(os === "windows"
        ? { guestOS: "Microsoft Windows Server 2022 (64-bit)", guestId: "windows2019srvNext_64Guest" }
        : { guestOS: "Rocky Linux (64-bit)", guestId: "rockylinux_64Guest" }),
      nics: [{ macAddress: "00:50:56:aa:bb:cc", network: "VM Network" }],
      disks: Array.from({ length: disks }, (_, i) => ({
        label: `Hard disk ${i + 1}`, fileName: `[ds1] w22/d${i}.vmdk`, capacityBytes: 1073741824,
        thinProvisioned: true, datastoreName: "ds1", relativePath: `w22/d${i}.vmdk`,
      })),
    }
  }

  function unconverted(overrides: Partial<V2vMigrationConfig> = {}): V2vMigrationConfig {
    return makeConfig({ sourceType: "vcenter", diskPaths: undefined, migrationType: "cold", convertGuest: false, ...overrides })
  }

  it("keeps the dots of the source name on the VM it creates (ui#1601)", { timeout: 15000 }, async () => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(source("linux", "bios") as any)
    diskListing = "disk-000.qcow2\n"

    await runPipelineToEnd("v2v-it-fqdn-unconverted", unconverted({ sourceVmName: "web_.example.local" }))

    expect(prisma.row.status).toBe("completed")
    // the label edge hyphen PVE refuses ("web-.example.local") is gone, the dots stay
    expect(createBody().get("name")).toBe("web.example.local")
  })

  it("names the fallback VM after the source the same way when virt-v2v wrote no domain XML (ui#1601)", { timeout: 15000 }, async () => {
    await runPipelineToEnd("v2v-it-fqdn-fallback", makeConfig({ sourceVmName: "-db.prod.example.local." }))

    expect(createBody().get("name")).toBe("db.prod.example.local")
  })

  it("imports a dirty Windows as it is: no virt-v2v, SATA boot disk, e1000 NIC, nothing written into the guest", { timeout: 15000 }, async () => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(source("windows", "bios", 2) as any)
    diskListing = "disk-000.qcow2\ndisk-001.qcow2\n"

    await runPipelineToEnd("v2v-it-unconverted-win", unconverted())

    expect(prisma.row.status).toBe("completed")
    const commands = sshCommands()
    // virt-v2v is neither required nor launched, nor anything that writes into the guest
    expect(v2vLaunches).toHaveLength(0)
    expect(commands.some(c => c.startsWith("which virt-v2v") || c.startsWith("virt-v2v --help"))).toBe(false)
    expect(commands.some(c => c.includes("virt-customize") || c.includes("guestfish"))).toBe(false)
    // no vCenter password file is ever written on the node: only virt-v2v reads it (lab 15/12)
    expect(commands.some(c => c.includes("v2v-pwfile-"))).toBe(false)
    // each download is written unchanged, in source order, on the staging of the file-based target
    const stage = commands.filter(c => c.startsWith("qemu-img convert -f vmdk "))
    expect(stage).toHaveLength(2)
    expect(stage[0]).toMatch(/^qemu-img convert -f vmdk -O qcow2 '[^']*\/disk-0\.vmdk' '[^']*\/proxcenter-v2v\/v2v-it-unconverted-win\/disk-000\.qcow2' 2>&1 && rm -f '[^']*\/disk-0\.vmdk'$/)
    expect(stage[1]).toContain("/disk-001.qcow2")
    // hardware the untouched guest has drivers for
    const body = createBody()
    expect(body.get("ostype")).toBe("win11")
    expect(body.get("net0")).toMatch(/^e1000,bridge=vmbr0,macaddr=00:50:56:aa:bb:cc/)
    // Proxmox multiplies cores by sockets: 1 x 2 keeps the source's 2 vCPUs (it made 2 x 2 before, lab 15/12)
    expect(body.get("cores")).toBe("1")
    expect(body.get("sockets")).toBe("2")
    expect(body.get("memory")).toBe("4096")
    const attached = attachedSlots()
    expect(attached.sata0).toMatch(/^local:120\/vm-120-disk-0\.qcow2/)
    expect(attached.scsi0).toMatch(/^local:120\/vm-120-disk-0\.qcow2|^local:120\/vm-120-disk-1\.qcow2/)
    expect(attached.boot).toBe("order=sata0")
    const logs = messages()
    expect(logs).toContain("Guest conversion is off: the disks are imported as they are, virt-v2v is not used")
    expect(logs.some(m => m.startsWith("Windows guest: boot disk on SATA and e1000 NICs"))).toBe(true)
  })

  it.each([false, true])("opens no download that names another file (conversion %s)", { timeout: 15000 }, async convertGuest => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(source("linux", "bios") as any)
    vmdkInfo = { "backing-filename": "/etc/x.vmdk", "full-backing-filename": "/etc/x.vmdk" }

    await runPipelineToEnd(`v2v-it-parent-${convertGuest}`, unconverted({ convertGuest }))

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain("names another file")
    expect(v2vLaunches).toHaveLength(0)
    expect(sshCommands().some(c => c.startsWith("qemu-img convert"))).toBe(false)
  })

  it.each([
    [1, "virt-v2v -i disk -if raw '"],
    [2, "virt-v2v -i libvirtxml '"],
  ])("converts %i disk(s) decoded to raw while they downloaded (discussion 1657)", { timeout: 15000 }, async (disks, input) => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(source("linux", "bios", disks) as any)
    vi.mocked(runVcenterNfcExport).mockImplementationOnce(async p => Array.from({ length: disks }, (_, i) => `${p.outputDir}/disk-${i}.nfcraw`))
    // Read as a VMDK, a raw disk would be refused.
    vmdkInfo = { format: "raw" }
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])

    await runPipelineToEnd(`v2v-it-decoded-${disks}`, unconverted({ convertGuest: true }))

    expect(prisma.row.status).toBe("completed")
    expect(v2vLaunches[0]).toContain(input)
    const xml = sshCommands().find(c => c.startsWith("printf ") && c.includes("<domain"))
    expect((xml?.match(/type='\\''raw'\\''/g) ?? []).length).toBe(disks === 1 ? 0 : disks)
    expect(sshCommands().some(c => c.startsWith("qemu-img info -f vmdk"))).toBe(false)
    // A decoded source left behind must never be listed as a disk to attach.
    expect(sshCommands().find(c => c.startsWith("ls -1 "))).toContain("nfcraw")
  })

  it("renames a decoded disk into place without the conversion, and gives a 5 TB import the time it needs", { timeout: 15000 }, async () => {
    const size = 5 * 1024 ** 4
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    const vm = source("linux", "bios")
    vm.disks[0].capacityBytes = size
    vi.mocked(parseVmConfig).mockReturnValue(vm as any)
    vi.mocked(runVcenterNfcExport).mockImplementationOnce(async p => [`${p.outputDir}/disk-0.nfcraw`])
    vi.mocked(pveFetch).mockImplementation((async (conn: unknown, path: string, init?: { method?: string }) =>
      path === "/storage/thin" ? { type: "lvmthin" } : pveRouter(conn, path, init)) as any)
    vi.mocked(executeSSH).mockImplementation((async (connId: string, host: string, command: string) =>
      command.startsWith("stat -c %s ") ? ok(String(size))
        : command.startsWith("qemu-img info ") ? ok(JSON.stringify({ "virtual-size": size, format: "raw" }))
        : sshRouter(connId, host, command)) as any)
    diskListing = "disk-000.raw\n"

    await runPipelineToEnd("v2v-it-decoded-raw", unconverted({ targetStorage: "thin" }))

    expect(prisma.row.error ?? null).toBeNull()
    expect(prisma.row.status).toBe("completed")
    expect(sshCommands().some(c => /^mv '[^']*\/disk-0\.nfcraw' '[^']*\/disk-000\.raw'/.test(c))).toBe(true)
    const copy = vi.mocked(executeSSH).mock.calls.find(c => String(c[2]).startsWith("qemu-img convert -n "))
    expect(copy?.[3]).toBe(diskCopyTimeoutMs(size))
  })

  it("copies no boot loader into an UEFI Windows and says how to boot it", { timeout: 15000 }, async () => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(source("windows", "efi") as any)
    diskListing = "disk-000.qcow2\n"

    await runPipelineToEnd("v2v-it-unconverted-efi", unconverted())

    expect(prisma.row.status).toBe("completed")
    expect(sshCommands().some(c => c.includes("EFI_FALLBACK") || c.includes("guestfish"))).toBe(false)
    expect(createBody().get("bios")).toBe("ovmf")
    expect(messages().some(m => m.startsWith("UEFI Windows guest imported unchanged"))).toBe(true)
  })

  it("keeps a Linux guest on VirtIO, and stages raw when the target is a block storage", { timeout: 15000 }, async () => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(source("linux", "bios") as any)
    vi.mocked(pveFetch).mockImplementation((async (conn: unknown, path: string, init?: { method?: string }) =>
      path === "/storage/thin" ? { type: "lvmthin" } : pveRouter(conn, path, init)) as any)
    diskListing = "disk-000.raw\n"

    await runPipelineToEnd("v2v-it-unconverted-linux", unconverted({ targetStorage: "thin" }))

    expect(prisma.row.status).toBe("completed")
    const commands = sshCommands()
    expect(commands.some(c => /^qemu-img convert -f vmdk -O raw '[^']*\/disk-0\.vmdk' '[^']*\/v2v-v2v-it-unconverted-linux\/disk-000\.raw'/.test(c))).toBe(true)
    expect(createBody().get("net0")).toMatch(/^virtio,bridge=vmbr0,macaddr=00:50:56:aa:bb:cc/)
    expect(createBody().get("ostype")).toBe("l26")
    expect(attachedSlots().scsi0).toMatch(/^thin:vm-120-disk-0/)
  })

  it("fails plainly when a download cannot be written, before any VM exists", { timeout: 15000 }, async () => {
    prisma.connection.findUnique.mockResolvedValue(VCENTER_CONN as any)
    vi.mocked(parseVmConfig).mockReturnValue(source("windows", "bios") as any)
    vi.mocked(executeSSH).mockImplementation((async (connId: string, host: string, command: string) =>
      command.startsWith("qemu-img convert -f vmdk ")
        ? { success: false, output: "qemu-img: Could not open 'disk-0.vmdk': No space left on device" }
        : sshRouter(connId, host, command)) as any)

    await runPipelineToEnd("v2v-it-unconverted-ko", unconverted())

    expect(prisma.row.status).toBe("failed")
    expect(String(prisma.row.error)).toContain("[Disk 1/1] Could not write the downloaded disk: qemu-img: Could not open 'disk-0.vmdk': No space left on device")
    expect(createBody()).toBeUndefined()
  })

  it("ignores the switch on a source other than vCenter: virt-v2v still runs", { timeout: 15000 }, async () => {
    queueV2vRuns([{ exit: 0, log: SUCCESS_LOG }])

    await runPipelineToEnd("v2v-it-unconverted-hyperv", makeConfig({ convertGuest: false }))

    expect(prisma.row.status).toBe("completed")
    expect(v2vLaunches).toHaveLength(1)
  })
})
