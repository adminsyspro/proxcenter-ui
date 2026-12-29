import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

/**
 * The NFC export phase of the cold vCenter path (#807), driven end to end with
 * SSH and SOAP faked: curl launches are recorded, each fake download advances
 * one step per poll, and the stream probe answers from the same fake state.
 * Fake timers stand in for the 5 s poll sleeps.
 */

vi.mock("@/lib/ssh/exec", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/ssh/exec")>()
  return { ...actual, executeSSH: vi.fn() } // keep the real shellEscape
})
vi.mock("@/lib/vmware/soap", () => ({
  soapExportVm: vi.fn(),
  soapExportSnapshot: vi.fn(),
  soapWaitForNfcLease: vi.fn(),
  soapNfcLeaseProgress: vi.fn(),
  soapNfcLeaseComplete: vi.fn(),
  soapNfcLeaseAbort: vi.fn(),
}))

import { executeSSH } from "@/lib/ssh/exec"
import {
  soapExportVm,
  soapExportSnapshot,
  soapWaitForNfcLease,
  soapNfcLeaseProgress,
  soapNfcLeaseComplete,
  soapNfcLeaseAbort,
} from "@/lib/vmware/soap"
import type { EsxiVmConfig, SoapSession } from "@/lib/vmware/soap"
import { runVcenterNfcExport, nfcNoConnectionMessage, type NfcExportParams, type NfcJobIo } from "./nfc-export"

const GiB = 1073741824
const OUT = "/tmp/v2v-job1"
const SESSION: SoapSession = { baseUrl: "https://vc.example", cookie: 'vmware_soap_session="abc"', insecureTLS: true } as SoapSession

/** One step of a fake download, applied at each poll of that disk. */
interface Step { size: number; position: number; exit?: number; eos?: boolean }

interface FakeDownload {
  pid: string
  steps: Step[]
  size: number
  position: number
  exit: number | null
  eos: boolean
  killed: boolean
}

let downloads: Map<string, FakeDownload>
let plans: Map<string, Step[]>
let capacities: Map<string, number>
let probeMode: "ok" | "fail"
/** The node stops answering (SSH timeout) once curl has exited, as a slow NFS flush does (#1021). */
let nodeDownAfterExit: boolean
/** Probe polls that time out before the node answers again. */
let probeTimeouts: number
/** Answer of the node's probe of the NFC download address: open, closed, or an SSH failure. */
let reachMode: "open" | "closed" | "sshDown"
let running: number
let peakRunning: number
let removed: string[]
let launchOrder: string[]
let curlStats: string
/** Whether the node's perl has the zlib module the stream decoder needs. */
let decoderReady: boolean
let curlStderr: string
let scripts: string[]

function ok(output = "") {
  return { success: true as const, output }
}

const TIMEOUT = { success: false as const, error: "orchestrator SSH timeout (30s)" }
const anyExited = () => [...downloads.values()].some(d => d.exit !== null)

/** Reverse shellEscape's single-quote wrapping (one level). */
function unq(s: string): string {
  const t = s.trim()
  if (!t.startsWith("'") || !t.endsWith("'")) return t
  return t.slice(1, -1).replaceAll("'\\''", "'")
}

/** Default plan: two polls of progress, then a clean exit at full capacity. */
function defaultPlan(capacity: number): Step[] {
  return [
    { size: Math.round(capacity * 0.1), position: Math.round(capacity * 0.5) },
    { size: Math.round(capacity * 0.2), position: capacity, exit: 0, eos: true },
  ]
}

function byCtrl(path: string): FakeDownload | undefined {
  return downloads.get(path.replace(/\.ctrl\.(pid|exit|err|stats|curlcfg)$/, ""))
}

async function sshRouter(_connId: string, _host: string, command: string) {
  if (command.includes("exec 3<>/dev/tcp/")) {
    if (reachMode === "sshDown") return TIMEOUT
    const ids = [...command.matchAll(/"ep-(\d+)=open"/g)].map(m => m[1])
    return ok(ids.map(i => `ep-${i}=${reachMode === "open" ? "open" : "closed"}`).join("\n"))
  }
  if (command.startsWith("nohup bash -c ")) {
    // The inner command is one single-quoted argument to bash; unwrap it before reading the curl config path.
    const inner = unq(command.slice("nohup bash -c ".length, command.lastIndexOf(" > /dev/null 2>&1 & echo $!")))
    const cfg = unq(/curl -K ('[^']*(?:'\\''[^']*)*')/.exec(inner)![1])
    const localPath = cfg.replace(/\.ctrl\.curlcfg$/, "")
    const capacity = capacities.get(localPath) ?? 100 * GiB
    // Digits only, as `echo $!` prints: the pipeline refuses anything else as a failed launch.
    const pid = String(4000 + downloads.size + 1)
    downloads.set(localPath, {
      pid, steps: [...(plans.get(localPath) ?? defaultPlan(capacity))],
      size: 0, position: 0, exit: null, eos: false, killed: false,
    })
    launchOrder.push(localPath)
    running++
    peakRunning = Math.max(peakRunning, running)
    return ok(pid)
  }
  if (command.startsWith("cat ") && command.includes(".ctrl.exit")) {
    const d = byCtrl(unq(command.slice(4).split(" 2>")[0]))!
    if (d.exit === null && !d.killed) {
      const step = d.steps.shift()
      if (step) {
        d.size = step.size
        d.position = step.position
        d.eos = step.eos ?? false
        if (step.exit !== undefined) {
          d.exit = step.exit
          running--
        }
      }
    }
    return ok(d.exit === null ? "RUNNING" : String(d.exit))
  }
  if (command.startsWith("perl -MCompress::Raw::Zlib ")) return ok(decoderReady ? "ok" : "Can't locate Compress/Raw/Zlib.pm in @INC")
  if (nodeDownAfterExit && anyExited() && (/^(perl|stat|head) /.test(command) || command.includes(".ctrl.status"))) return TIMEOUT
  if (command.startsWith("cat ") && command.includes(".ctrl.status")) {
    const file = unq(command.slice(4).split(" 2>")[0]).replace(/\.ctrl\.status$/, "")
    const d = downloads.get(file)!
    if (d.size === 0) return ok("")
    return ok(`size=${d.size} pos=${d.size} position=${d.position} capacity=${capacities.get(file)} eos=${d.eos ? 1 : 0}`)
  }
  if (command.startsWith("perl ")) {
    if (probeTimeouts > 0) {
      probeTimeouts--
      return TIMEOUT
    }
    if (probeMode === "fail") return ok("PROBE_FAILED")
    const file = unq(command.split(" ")[2])
    const d = downloads.get(file)!
    const capacity = capacities.get(file) ?? 100 * GiB
    return ok(`size=${d.size} pos=${d.size} position=${d.position} capacity=${capacity} eos=${d.eos ? 1 : 0}`)
  }
  if (command.startsWith("stat -c '%s' ")) {
    const d = downloads.get(unq(command.slice("stat -c '%s' ".length).split(" 2>")[0]))
    return ok(String(d?.size ?? 0))
  }
  if (command.startsWith("head -c 4 ")) return ok("KDMV")
  if (command.startsWith("tail -c 1000 ")) return ok(curlStderr)
  if (command.startsWith("printf '%s' ")) scripts.push(command)
  if (command.startsWith("cat ") && command.includes(".ctrl.stats")) return ok(curlStats)
  if (command.startsWith("pkill ") || command.startsWith("kill ")) {
    // curl runs under a `bash -c` wrapper whose pid is what nohup echoed: a
    // kill of the wrapper alone leaves curl streaming (and the lease alive).
    // The fake only counts a download as stopped when its children are killed.
    const m = /^pkill -TERM -P (\S+) 2>\/dev\/null; kill \1 2>\/dev\/null/.exec(command)
    if (m) {
      for (const d of downloads.values()) {
        if (d.pid === m[1] && !d.killed && d.exit === null) {
          d.killed = true
          running--
        }
      }
    }
    for (const q of command.matchAll(/'([^']+)'/g)) removed.push(q[1])
    return ok("")
  }
  if (command.startsWith("rm -f ")) {
    for (const m of command.matchAll(/'([^']+)'/g)) removed.push(m[1])
    return ok("")
  }
  // mkdir -p, printf of the curl config and of the probe script, echo pid: plain success
  return ok("")
}

function makeIo() {
  const logs: Array<{ msg: string; level: string }> = []
  const updates: Array<Record<string, unknown>> = []
  let cancelled = false
  const io: NfcJobIo = {
    appendLog: vi.fn(async (_jobId, msg, level = "info") => { logs.push({ msg, level }) }),
    updateJob: vi.fn(async (_jobId, _status, extra) => { updates.push(extra) }),
    isCancelled: vi.fn(() => cancelled),
  }
  return { io, logs, updates, cancel: () => { cancelled = true } }
}

function vmConfig(capacityList: number[]): EsxiVmConfig {
  return {
    disks: capacityList.map((c, i) => ({ label: `Hard disk ${i + 1}`, fileName: `[ds] vm/disk${i}.vmdk`, capacityBytes: c, thinProvisioned: true, datastoreName: "ds", relativePath: `vm/disk${i}.vmdk` })),
  } as unknown as EsxiVmConfig
}

function setupDisks(capacityList: number[]) {
  capacityList.forEach((c, i) => {
    capacities.set(`${OUT}/disk-${i}.vmdk`, c)
    capacities.set(`${OUT}/disk-${i}.nfcraw`, c)
  })
  vi.mocked(soapWaitForNfcLease).mockResolvedValue(
    capacityList.map((_c, i) => ({ key: `d${i}`, url: `https://vc.example/nfc/disk-${i}.vmdk`, fileSize: 0, disk: true, targetId: `disk-${i}.vmdk` })),
  )
  return vmConfig(capacityList)
}

async function runToEnd<T>(p: Promise<T>, seconds = 400): Promise<T> {
  let settled = false
  const guarded = p.finally(() => { settled = true })
  // Attach a handler now: a rejection landing mid-loop must not surface as unhandled.
  guarded.catch(() => {})
  for (let i = 0; i < seconds && !settled; i++) await vi.advanceTimersByTimeAsync(1000)
  if (!settled) throw new Error("export did not settle within the fake-time budget")
  return guarded
}

function exportWith(io: NfcJobIo, config: EsxiVmConfig | null, concurrency: number, onDiskReady?: NfcExportParams["onDiskReady"]) {
  return runVcenterNfcExport({
    jobId: "job1",
    targetConnectionId: "conn-target",
    sourceVmId: "vm-1",
    nodeIp: "10.0.0.1",
    session: SESSION,
    outputDir: OUT,
    sourceVmwareConfig: config,
    snapshotMor: null,
    band: { offset: 0, scale: 50 },
    concurrency,
    onDiskReady,
  }, io)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  downloads = new Map()
  plans = new Map()
  capacities = new Map()
  probeMode = "ok"
  nodeDownAfterExit = false
  probeTimeouts = 0
  reachMode = "open"
  running = 0
  peakRunning = 0
  removed = []
  launchOrder = []
  curlStats = "http_code=200\nsize_download=1"
  curlStderr = ""
  decoderReady = true
  scripts = []
  let leases = 0
  vi.mocked(executeSSH).mockImplementation(sshRouter as any)
  vi.mocked(soapExportVm).mockImplementation(async () => `lease-${++leases}`)
  vi.mocked(soapExportSnapshot).mockImplementation(async () => `snap-lease-${++leases}`)
  vi.mocked(soapNfcLeaseProgress).mockResolvedValue(undefined)
  vi.mocked(soapNfcLeaseComplete).mockResolvedValue(undefined)
  vi.mocked(soapNfcLeaseAbort).mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("runVcenterNfcExport", () => {
  it("downloads the disks in parallel up to the concurrency limit, one fresh lease each", async () => {
    const { io, logs } = makeIo()
    const config = setupDisks([100 * GiB, 100 * GiB, 100 * GiB])

    const paths = await runToEnd(exportWith(io, config, 2))

    expect(paths).toEqual([`${OUT}/disk-0.vmdk`, `${OUT}/disk-1.vmdk`, `${OUT}/disk-2.vmdk`])
    expect(peakRunning).toBe(2)
    expect(launchOrder.slice(0, 2)).toEqual([`${OUT}/disk-0.vmdk`, `${OUT}/disk-1.vmdk`])
    // one probe lease to count the disks, then one lease per disk, all completed
    expect(soapExportVm).toHaveBeenCalledTimes(4)
    expect(soapNfcLeaseComplete).toHaveBeenCalledTimes(4)
    expect(soapNfcLeaseAbort).not.toHaveBeenCalled()
    expect(logs.some(l => l.msg.includes("up to 2 at a time"))).toBe(true)
  })

  it("stays sequential when the concurrency is 1", async () => {
    const { io } = makeIo()
    const config = setupDisks([10 * GiB, 10 * GiB])
    await runToEnd(exportWith(io, config, 1))
    expect(peakRunning).toBe(1)
  })

  it("reports progress from the position inside the disk, not from the bytes on the wire", async () => {
    const { io, logs, updates } = makeIo()
    const config = setupDisks([100 * GiB])

    await runToEnd(exportWith(io, config, 2))

    // First poll: 10 GiB on the wire, half of the disk streamed -> 50 % of the disk, 25 % of the 0..50 band.
    const halfway = updates.find(u => u.progress === 25)
    expect(halfway).toBeDefined()
    expect(halfway!.bytesTransferred).toBe(BigInt(50 * GiB))
    expect(halfway!.totalBytes).toBe(BigInt(100 * GiB))
    expect(logs.some(l => l.msg.includes("[NFC disk 1/1] 50% (50.0 GB of 100.0 GB, 10.0 GB on the wire"))).toBe(true)
    // Done: the band is full and the completion line shows both units.
    expect(updates.at(-1)!.progress).toBe(50)
    expect(logs.some(l => l.level === "success" && l.msg.includes("20.0 GB on the wire for a 100.0 GB disk"))).toBe(true)
    expect(logs.some(l => l.msg.includes("until the stream header confirms the size"))).toBe(true)
    // No more "expected ~X GB" warning on a healthy thin disk.
    expect(logs.some(l => l.level === "warn")).toBe(false)
  })

  it("takes the capacity from the stream header when vCenter gave no size at all", async () => {
    const { io, updates } = makeIo()
    setupDisks([100 * GiB])
    await runToEnd(exportWith(io, null, 1))
    expect(updates.some(u => u.progress === 25 && u.totalBytes === BigInt(100 * GiB))).toBe(true)
  })

  it("kills the running downloads, aborts the leases and removes every file when one disk fails", async () => {
    const { io } = makeIo()
    const config = setupDisks([100 * GiB, 100 * GiB])
    plans.set(`${OUT}/disk-1.vmdk`, [{ size: 1024, position: 0, exit: 22 }])
    // disk-0 would need several polls: it must be interrupted, not finished.
    plans.set(`${OUT}/disk-0.vmdk`, Array.from({ length: 30 }, (_, n) => ({ size: n * GiB, position: n * 2 * GiB })))

    await expect(runToEnd(exportWith(io, config, 2))).rejects.toThrow(/curl exit 22/)

    const disk0 = downloads.get(`${OUT}/disk-0.vmdk`)!
    expect(disk0.killed).toBe(true)
    expect(removed).toContain(`${OUT}/disk-0.vmdk`)
    expect(removed).toContain(`${OUT}/disk-1.vmdk`)
    expect(soapNfcLeaseAbort).toHaveBeenCalled()
    expect(running).toBe(0)
  })

  it("stops every download when the job is cancelled", async () => {
    const { io, cancel } = makeIo()
    const config = setupDisks([100 * GiB, 100 * GiB])
    for (const i of [0, 1]) {
      plans.set(`${OUT}/disk-${i}.vmdk`, Array.from({ length: 30 }, (_, n) => ({ size: n * GiB, position: n * 2 * GiB })))
    }
    const run = exportWith(io, config, 2)
    await vi.advanceTimersByTimeAsync(7000)
    cancel()

    await expect(runToEnd(run)).rejects.toThrow("Migration cancelled")
    expect([...downloads.values()].every(d => d.killed)).toBe(true)
    expect(running).toBe(0)
  })

  it("falls back to bytes on the wire when the probe cannot run, and says so once", async () => {
    const { io, logs, updates } = makeIo()
    const config = setupDisks([100 * GiB])
    probeMode = "fail"
    plans.set(`${OUT}/disk-0.vmdk`, [
      { size: 30 * GiB, position: 0 },
      { size: 40 * GiB, position: 0 },
      { size: 45 * GiB, position: 0, exit: 0 },
    ])

    await runToEnd(exportWith(io, config, 1))

    // 30 GiB on the wire out of a 100 GiB disk: 30 % of the disk, 15 % of the band.
    expect(updates.some(u => u.progress === 15)).toBe(true)
    expect(logs.filter(l => l.level === "warn" && l.msg.includes("probe")).length).toBe(1)
  })

  it("warns when curl finished but the stream has no end-of-stream marker", async () => {
    const { io, logs } = makeIo()
    const config = setupDisks([100 * GiB])
    plans.set(`${OUT}/disk-0.vmdk`, [{ size: 5 * GiB, position: 60 * GiB, exit: 0, eos: false }])

    const paths = await runToEnd(exportWith(io, config, 1))

    expect(paths).toHaveLength(1)
    expect(logs.some(l => l.level === "warn" && l.msg.includes("end-of-stream"))).toBe(true)
  })

  it("shows an empty thin disk in megabytes rather than as 0.0 GB", async () => {
    const { io, logs } = makeIo()
    const config = setupDisks([8 * GiB])
    plans.set(`${OUT}/disk-0.vmdk`, [{ size: 68608, position: 8 * GiB, exit: 0, eos: true }])

    await runToEnd(exportWith(io, config, 1))

    expect(logs.some(l => l.level === "success" && l.msg.includes("Download complete") && l.msg.includes("0.1 MB on the wire for a 8.0 GB disk"))).toBe(true)
  })

  it("keeps a finished download whose header was valid when the node stops answering afterwards (#1021)", async () => {
    const { io, logs } = makeIo()
    const config = setupDisks([1900 * GiB])
    nodeDownAfterExit = true

    const paths = await runToEnd(exportWith(io, config, 1))

    expect(paths).toEqual([`${OUT}/disk-0.vmdk`])
    expect(removed).not.toContain(`${OUT}/disk-0.vmdk`)
    expect(logs.some(l => l.level === "warn" && l.msg.includes("header was valid") && l.msg.includes("did not answer"))).toBe(true)
    expect(logs.some(l => l.msg.includes("perl missing"))).toBe(false)
    // The checks after the download get the long timeout, three attempts of it.
    const finalProbes = vi.mocked(executeSSH).mock.calls.filter(c => c[2].startsWith("perl ") && c[3] === 300_000)
    expect(finalProbes).toHaveLength(3)
  })

  it("does not give up on the probe when a poll times out", async () => {
    const { io, logs, updates } = makeIo()
    const config = setupDisks([100 * GiB])
    probeTimeouts = 1
    plans.set(`${OUT}/disk-0.vmdk`, [
      { size: 10 * GiB, position: 30 * GiB },
      { size: 15 * GiB, position: 50 * GiB },
      { size: 20 * GiB, position: 100 * GiB, exit: 0, eos: true },
    ])

    await runToEnd(exportWith(io, config, 1))

    expect(logs.some(l => l.msg.includes("perl missing"))).toBe(false)
    expect(updates.some(u => u.progress === 25)).toBe(true)
    expect(logs.some(l => l.level === "warn")).toBe(false)
  })

  it("blames the node, not vCenter, when it cannot verify a stream it never saw a header for", async () => {
    const { io } = makeIo()
    const config = setupDisks([100 * GiB])
    probeMode = "fail"
    nodeDownAfterExit = true
    plans.set(`${OUT}/disk-0.vmdk`, [
      { size: 30 * GiB, position: 0 },
      { size: 45 * GiB, position: 0, exit: 0 },
    ])

    const run = exportWith(io, config, 1)
    await expect(runToEnd(run)).rejects.toThrow(/Could not verify the NFC disk download .* the node did not answer/)
  })

  it("exports from the snapshot when a snapshot MOR is given", async () => {
    const { io } = makeIo()
    const config = setupDisks([10 * GiB])
    await runToEnd(runVcenterNfcExport({
      jobId: "job1", targetConnectionId: "conn-target", sourceVmId: "vm-1", nodeIp: "10.0.0.1",
      session: SESSION, outputDir: OUT, sourceVmwareConfig: config, snapshotMor: "snapshot-9",
      band: { offset: 0, scale: 50 }, concurrency: 1,
    }, io))
    expect(soapExportSnapshot).toHaveBeenCalledWith(SESSION, "snapshot-9")
    expect(soapExportVm).not.toHaveBeenCalled()
  })

  it("probes the download address from the node before any download, and stops at once when it does not answer", async () => {
    const { io, logs } = makeIo()
    const config = setupDisks([100 * GiB])
    vi.mocked(soapWaitForNfcLease).mockResolvedValue([{ key: "d0", url: "https://vc-proxy.example.com:8443/nfc/x/disk-0.vmdk", fileSize: 0, disk: true, targetId: "disk-0.vmdk" }])
    reachMode = "closed"
    await expect(runToEnd(runVcenterNfcExport({
      jobId: "job1", targetConnectionId: "conn-target", sourceVmId: "vm-1", nodeIp: "10.0.0.1", nodeName: "pve3",
      session: SESSION, outputDir: OUT, sourceVmwareConfig: config, snapshotMor: null, band: { offset: 0, scale: 50 }, concurrency: 1,
    }, io))).rejects.toThrow(/The Proxmox node pve3 cannot reach vc-proxy\.example\.com:8443, where the source disks are downloaded from/)
    expect(launchOrder).toEqual([])
    expect(logs.some(l => l.msg.includes("Opening fresh NFC lease"))).toBe(false)
  })

  it("says the address answered, and downloads anyway when the probe itself could not run", async () => {
    const first = makeIo()
    await runToEnd(exportWith(first.io, setupDisks([10 * GiB]), 1))
    expect(first.logs.some(l => l.level === "success" && l.msg === "NFC download address reachable from target: vc.example:443")).toBe(true)
    reachMode = "sshDown"
    downloads = new Map()
    const second = makeIo()
    await runToEnd(exportWith(second.io, setupDisks([10 * GiB]), 1))
    expect(second.logs.some(l => l.level === "warn" && l.msg.startsWith("Could not probe the NFC download address from the node"))).toBe(true)
    expect(launchOrder).toHaveLength(2)
  })

  it("explains a download that never connected by the node's route, not by the certificate or the session", async () => {
    const { io } = makeIo()
    const config = setupDisks([100 * GiB])
    plans.set(`${OUT}/disk-0.vmdk`, [{ size: 0, position: 0, exit: 28 }])
    curlStats = "http_code=000\nnum_connects=0\ntime_total=133.98"
    const err = (await runToEnd(exportWith(io, config, 1)).then(() => new Error("no failure"), e => e)) as Error
    expect(err.message).toMatch(/^The Proxmox node target could not connect to vc\.example:443 \(curl exit 28, no connection made\)/)
    expect(err.message).not.toContain("Common causes")
  })
})

describe("runVcenterNfcExport with a disk past what a VMDK can address (discussion 1657)", () => {
  const TB5 = 5000 * GiB
  const raw = (i: number) => `${OUT}/disk-${i}.nfcraw`
  const launches = () => vi.mocked(executeSSH).mock.calls.map(c => String(c[2])).filter(c => c.startsWith("nohup bash -c "))

  it("decodes every disk of the VM while it downloads and returns raw files", async () => {
    const { io, logs, updates } = makeIo()
    const config = setupDisks([60 * GiB, TB5])

    const paths = await runToEnd(exportWith(io, config, 2))

    expect(paths).toEqual([raw(0), raw(1)])
    expect(launches()).toHaveLength(2)
    expect(launches()[0]).toContain(`${OUT}/nfc-decode.pl`)
    // curl hands the stream to the decoder instead of writing the VMDK.
    const cfg = scripts.find(c => c.includes("disk-1.nfcraw.ctrl.curlcfg"))!
    expect(cfg).toContain('output = "/dev/fd/3"')
    expect(cfg).not.toContain("disk-1.vmdk\"\noutput")
    expect(logs.some(l => l.level === "info" && l.msg.includes("decoded to raw while they download"))).toBe(true)
    expect(logs.some(l => l.level === "warn")).toBe(false)
    expect(updates.at(-1)!.progress).toBe(50)
    // Neither script stays on the node.
    expect(removed).toEqual(expect.arrayContaining([`${OUT}/nfc-decode.pl`, `${OUT}/nfc-probe.pl`]))
  })

  it("reads progress from the decoder", async () => {
    const { io, logs } = makeIo()
    const config = setupDisks([TB5])
    await runToEnd(exportWith(io, config, 1))
    expect(logs.some(l => l.msg.includes("[NFC disk 1/1] 50% (2500.0 GB of 5000.0 GB, 500.0 GB on the wire"))).toBe(true)
    expect(logs.some(l => l.level === "success" && l.msg.includes("1000.0 GB on the wire for a 5000.0 GB disk"))).toBe(true)
  })

  it("keeps the plain VMDK download for the VMs under the limit", async () => {
    const { io } = makeIo()
    await runToEnd(exportWith(io, setupDisks([1000 * GiB]), 1))
    expect(launches()[0]).not.toContain("nfc-decode.pl")
  })

  it("stops before any download when the node cannot run the decoder", async () => {
    decoderReady = false
    const { io } = makeIo()
    await expect(runToEnd(exportWith(io, setupDisks([TB5]), 1))).rejects.toThrow(/cannot decode the disk stream.*Can't locate Compress/)
    expect(launchOrder).toEqual([])
  })

  it("names a full temporary storage and removes the partial disk", async () => {
    curlStderr = "cannot write /tmp/v2v-job1/disk-0.nfcraw: No space left on device"
    const { io } = makeIo()
    const config = setupDisks([TB5])
    plans.set(raw(0), [{ size: GiB, position: GiB, exit: 1004 }])
    await expect(runToEnd(exportWith(io, config, 1))).rejects.toThrow(/temporary storage of the node.*No space left on device/)
    expect(removed).toContain(raw(0))
  })

  it("keeps a disk decoded to its end when the node stops answering afterwards", async () => {
    nodeDownAfterExit = true
    const { io, logs } = makeIo()
    const paths = await runToEnd(exportWith(io, setupDisks([TB5]), 1))
    expect(paths).toEqual([raw(0)])
    expect(removed).not.toContain(raw(0))
    expect(logs.some(l => l.level === "warn")).toBe(false)
  })

  it("waits for a slow storage to flush once the whole stream has arrived", async () => {
    const { io } = makeIo()
    const config = setupDisks([TB5])
    const flushing = { size: 900 * GiB, position: TB5, eos: true }
    // 8 minutes without a byte more, past the 5 minutes that stop a stalled download.
    plans.set(raw(0), [...Array.from({ length: 96 }, () => flushing), { ...flushing, exit: 0 }])
    await expect(runToEnd(exportWith(io, config, 1), 900)).resolves.toEqual([raw(0)])
  })

  it("still stops a download that stalls before its end", async () => {
    const { io } = makeIo()
    const config = setupDisks([TB5])
    plans.set(raw(0), Array.from({ length: 100 }, () => ({ size: 10 * GiB, position: 20 * GiB })))
    await expect(runToEnd(exportWith(io, config, 1), 900)).rejects.toThrow(/stalled: no progress for 5 min/)
    expect(removed).toContain(raw(0))
  })
})

describe("runVcenterNfcExport and the caller's look at each disk (discussion 1657)", () => {
  it("hands over each disk once it is on the node, before the next one starts", async () => {
    const { io } = makeIo()
    const seen: Array<{ index: number; total: number; path: string; launched: number }> = []

    await runToEnd(exportWith(io, setupDisks([GiB, GiB]), 1, async d => { seen.push({ ...d, launched: launchOrder.length }) }))

    expect(seen).toEqual([
      { index: 0, total: 2, path: `${OUT}/disk-0.vmdk`, launched: 1 },
      { index: 1, total: 2, path: `${OUT}/disk-1.vmdk`, launched: 2 },
    ])
  })

  it("stops the other downloads and removes every file when the caller refuses a disk", async () => {
    const { io } = makeIo()
    const config = setupDisks([GiB, 1000 * GiB, GiB])
    plans.set(`${OUT}/disk-1.vmdk`, Array.from({ length: 300 }, (_, i) => ({ size: (i + 1) * 1000000, position: (i + 1) * 1000000 })))

    await expect(runToEnd(exportWith(io, config, 2, async d => { if (d.index === 0) throw new Error("C: is full") }))).rejects.toThrow("C: is full")

    expect(launchOrder).toEqual([`${OUT}/disk-0.vmdk`, `${OUT}/disk-1.vmdk`])
    expect(downloads.get(`${OUT}/disk-1.vmdk`)!.killed).toBe(true)
    expect(removed).toEqual(expect.arrayContaining([0, 1, 2].map(i => `${OUT}/disk-${i}.vmdk`)))
  })
})

describe("nfcNoConnectionMessage", () => {
  it("only explains exits 7 and 28 that made no connection", () => {
    expect(nfcNoConnectionMessage("pve3", "https://h:8443/nfc/x", 7, "num_connects=0", "curl: (7) Failed")).toContain("pve3 could not connect to h:8443 (curl exit 7")
    expect(nfcNoConnectionMessage("pve3", "http://h/nfc/x", 28, "a=1\nnum_connects=0", "")).toContain("h:80")
    expect(nfcNoConnectionMessage("pve3", "not a url", 28, "num_connects=0", "")).toContain("could not connect to not a url")
    expect(nfcNoConnectionMessage("pve3", "https://h/nfc/x", 28, "num_connects=1", "")).toBeNull()
    expect(nfcNoConnectionMessage("pve3", "https://h/nfc/x", 22, "num_connects=0", "")).toBeNull()
  })
})
