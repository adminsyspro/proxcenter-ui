import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { beforeAll, describe, expect, it, vi } from "vitest"

// The warm engine runs its node commands through executeSSH, which asks the
// orchestrator first. The orchestrator relays a command only when it matches
// its allowlist, and its warm patterns are anchored on the exact text built
// here: a command whose shape changes is refused there, and the frontend then
// runs it over its own SSH channel while the orchestrator logs a refusal.
//
// This file records what the warm engine really sends (the real functions,
// with executeSSH replaced by a recorder) into orchestrator-corpus.json. The
// orchestrator keeps a copy of that file and replays it against its allowlist
// (internal/api/testdata/warm_ssh_corpus.json, TestWarmCorpus).
//
// When this test fails, a warm command changed, appeared or went away:
//   1. UPDATE_WARM_CORPUS=1 npx vitest run src/lib/migration/warm/orchestrator-corpus.test.ts
//   2. copy orchestrator-corpus.json over the orchestrator's testdata file and
//      update its allowlist until its replay passes.

vi.mock("@/lib/ssh/exec", async importActual => {
  const actual = await importActual<typeof import("@/lib/ssh/exec")>()

  return { ...actual, executeSSH: vi.fn() }
})
vi.mock("@/lib/db/prisma", () => ({ prisma: {} }))
vi.mock("@/lib/connections/getConnection", () => ({ getConnectionById: async () => ({ baseUrl: "https://10.0.0.1:8006" }) }))
vi.mock("../pve-tasks", () => ({ getNodeSshEndpointForMigration: async () => "10.0.0.1" }))

import { executeSSH, shellEscape as q } from "@/lib/ssh/exec"
import manifest from "@/lib/ssh/ssh-call-sites.json"

import { buildFaultInjectCmd, buildQemuImgCheckCmd, buildQemuImgInfoCmd, buildRegionHashScript, verifyDiskIntegrity } from "../integrity"
import { conversionSweepCommand } from "../conversion-sweep"
import { buildApplyScripts } from "./block-applier"
import { buildEndCopyCmd, buildStopCopyCmd } from "./cancel-watch"
import { detectChangedExtentsByChecksum, scanBlockChecksums } from "./checksum-detector"
import { buildOverlayScript, convertGuestAtCutover, convertGuestForTest, virtV2vSupportCommand } from "./guest-conversion"
import { checkGuestConversionNode } from "./guest-conversion-node"
import { probeConversionSpace } from "./conversion-space"
import { checkNfcReachability } from "./nfc-reachability"
import { sweepOrphanReaders } from "./orphan-readers"
import { buildRateFileWriteCmd } from "./rate-file"
import { buildThickZeroScript } from "./target-provision"
import { buildThumbprintCmd } from "./thumbprint"
import { checkVddkPreflight } from "./vddk-preflight"
import { buildOpenVddkInstallScript } from "./vddk-provision"
import { buildJobReaderSweepCmd, startVddkReader, stopVddkReader, withReaderLog } from "./vddk-reader"
import { NODE_BOOT_CMD } from "./node-boot"
import type { VddkOpts } from "./vddk-cmd"
import { readAllocatedExtents, startXapiReader, stopXapiReader } from "./xapi-reader"
import { checkNbdNodePreflight } from "./xcpng-node-preflight"

interface Entry {
  /** Stable name: the scenario, then the rank of the command in it. */
  id: string
  /** Source file of the call site, relative to src/. */
  file: string
  /** True when the call streams or guards inactivity: executeSSH never offers it to the orchestrator. */
  stream: boolean
  command: string
}

const CORPUS = join(__dirname, "orchestrator-corpus.json")
const SRC = join(__dirname, "..", "..", "..")
const WARM = "lib/migration/warm/"

const ssh = executeSSH as unknown as ReturnType<typeof vi.fn>
const entries: Entry[] = []
const seen = new Set<string>()

type Reply = { success: boolean; output?: string; error?: string }
type Answer = (cmd: string) => Reply | undefined

const ok = (output = ""): Reply => ({ success: true, output })

function add(id: string, file: string, command: string, stream = false) {
  if (seen.has(command)) return
  seen.add(command)
  entries.push({ id, file, stream, command })
}

/** Run a piece of the warm engine and record every command it sends, in order. */
async function record(id: string, file: string, run: () => Promise<unknown>, answer: Answer = () => undefined) {
  let n = 0

  ssh.mockReset()
  ssh.mockImplementation(async (_c: string, _n: unknown, cmd: string, _t?: number, opts: { onData?: unknown; inactivityMs?: unknown; stdin?: unknown } = {}) => {
    add(`${id}#${++n}`, file, cmd, opts.onData !== undefined || opts.inactivityMs !== undefined || opts.stdin !== undefined)

    return answer(cmd) ?? ok()
  })
  await run().catch(() => {})
}

/** A command written inline at its call site: the corpus rebuilds it, and the source must still hold that template. */
function inline(id: string, file: string, template: string, command: string, stream = false) {
  expect(readFileSync(join(SRC, file), "utf8"), `${file} no longer builds ${id} this way`).toContain(template)
  add(id, file, command, stream)
}

const JOB = "cmjob0000000000000000001"
const OLD_JOB = "cmold0000000000000000002"
const NODE = "10.0.0.1"
const VOL = "/dev/pve/vm-105-disk-0"
const VOL2 = "/dev/zvol/rpool/data/vm-105-disk-1"
const NBD = "/dev/nbd3"
const SOCK = `/tmp/proxcenter-vddk-${JOB}-0.sock`
const XSOCK = `/tmp/proxcenter-xapi-${JOB}-0.sock`

const VDDK: VddkOpts = {
  sock: SOCK, libdir: "/opt/openvddk", server: "vcenter.example.test", user: "administrator@vsphere.local",
  passwordFile: `/tmp/proxcenter-vddk-${JOB}-0.pw`, thumbprint: "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD",
  moref: "vm-42", diskPath: "[datastore1] John's VM/John's VM.vmdk", snapshot: "snapshot-77",
}

const XAPI = {
  sock: XSOCK, address: "10.0.0.5", port: 10809, exportname: "/0a1b2c3d?session_id=OpaqueRef:11111111-2222-3333-4444-555555555555",
  cert: "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUexample\n-----END CERTIFICATE-----",
}

const REGION = { index: 0, offset: 0, length: 4194304, kind: "first" as const }

const msg = (type: string, message: string) => JSON.stringify({ message, timestamp: "2026-10-19T08:35:37+02:00", type })

const V2V_OK = [
  msg("message", "Converting Rocky Linux 9.8 (Blue Onyx) (rocky9) to run on KVM"),
  msg("info", "This guest has virtio drivers installed."),
  msg("message", "Finishing off"),
].join("\n")

/** The node of a conversion that goes well, as guest-conversion.test.ts answers it. */
function conversionNode(o: { prereqs?: string; commit?: string; exit?: string; log?: string } = {}): Answer {
  const exits = ["RUNNING", o.exit ?? "0"]

  return cmd => {
    if (cmd.startsWith("test -x")) return ok(o.prereqs ?? "v2v-in-place\nvirtio-win\nsrvany\nnbd-chain\nv2v-version=2.6.0\nv2v-probed\nv2v-knows=2k25\n")
    if (cmd.startsWith("nohup bash")) return ok("4242\n")
    if (cmd.startsWith("cat ") && cmd.includes("/exit")) return ok(exits.length > 1 ? exits.shift() : exits[0])
    if (cmd.startsWith("cat ") && cmd.includes("/commit-exit")) return ok(o.commit ?? "ok")
    if (cmd.startsWith("cat ") && cmd.includes("/nbd-fallback")) return ok("RUNNING")
    if (cmd.startsWith("cat ") && cmd.includes("v2v.log")) return ok(o.log ?? V2V_OK)
    if (cmd.startsWith("cat ") && cmd.includes("online-disks.exit")) return ok("0\n\n")
    if (cmd.startsWith("cat ") && cmd.includes("inspect-probe.txt")) return ok("fs /dev/sda1\nend\n")

    return undefined
  }
}

const readerNode: Answer = cmd => {
  if (cmd.startsWith("test -S")) return ok("EXISTS")
  if (cmd.includes("nbd-client -unix")) return ok(`NBD_DEV=${NBD}`)

  return undefined
}

async function build() {
  const log = async () => {}
  const conversion = { jobId: JOB, connectionId: "c1", nodeIp: NODE, name: "guest", firmware: "efi" as const, isWindows: false, devices: [VOL], log, isCancelled: () => false, pollMs: 1 }

  // ── Preflight of the node and of the copy path ──
  await record("vddk-preflight", `${WARM}vddk-preflight.ts`, () => checkVddkPreflight("c1", NODE, "/opt/openvddk"))
  await record("conversion-preflight", `${WARM}guest-conversion-node.ts`, () => checkGuestConversionNode("c1", "pve1"))
  await record("conversion-space", `${WARM}conversion-space.ts`, () => probeConversionSpace("c1", NODE))
  inline("v2v-support-probe", "lib/migration/v2v-preflight.ts", "probe(`${virtV2vSupportCommand()}; true`)", `${virtV2vSupportCommand()}; true`)
  inline("openvddk-install", `${WARM}vddk-provision.ts`, "`bash -c ${shellEscape(buildOpenVddkInstallScript({ libdir, proxy }))}`", `bash -c ${q(buildOpenVddkInstallScript({}))}`)
  // ui#1486: the same script on a cluster that declares an HTTP proxy.
  add("openvddk-install-proxied", `${WARM}vddk-provision.ts`, `bash -c ${q(buildOpenVddkInstallScript({ proxy: { url: "http://proxy.example.test:3128", display: "http://proxy.example.test:3128" } }))}`)
  await record("copy-reach-esxi", `${WARM}nfc-reachability.ts`, () => checkNfcReachability("c1", NODE, "10.0.0.21"))
  await record("copy-reach-vcenter-name", `${WARM}nfc-reachability.ts`, () => checkNfcReachability("c1", NODE, "10.0.0.21", [902], "vcenter.example.test"))
  await record("copy-reach-vcenter-ip", `${WARM}nfc-reachability.ts`, () => checkNfcReachability("c1", NODE, "esxi-1.example.test", [902], "10.0.0.20"))
  await record("copy-reach-ipv6", `${WARM}nfc-reachability.ts`, () => checkNfcReachability("c1", NODE, "fd00::21", [902], "[fd00::20]"))
  inline("thumbprint", `${WARM}warm-pipeline.ts`, "buildThumbprintCmd(copy.server)", buildThumbprintCmd("vcenter.example.test"))
  add("thumbprint-ipv6", `${WARM}warm-pipeline.ts`, buildThumbprintCmd("[fd00::20]"))

  // ── Readers left by a dead run ──
  const leftovers = [
    `4242 nbdkit -f -r -U /tmp/proxcenter-vddk-${OLD_JOB}-0.sock --filter=rate --filter=retry vddk`,
    `4243 nbdkit -f -r -U /tmp/proxcenter-xapi-${OLD_JOB}-1.sock --filter=rate nbd`,
  ].join("\n")

  await record("orphan-readers", `${WARM}orphan-readers.ts`, () => sweepOrphanReaders({
    connectionId: "c1", nodeIp: NODE, nodeName: "pve1", currentJobId: JOB, log,
    prisma: { migrationJob: { findMany: async () => [{ id: OLD_JOB, status: "failed" }] } },
  }), cmd => cmd.startsWith("pgrep") ? ok(leftovers) : undefined)
  await record("orphan-readers-one", `${WARM}orphan-readers.ts`, () => sweepOrphanReaders({
    connectionId: "c1", nodeIp: NODE, nodeName: "pve1", currentJobId: JOB, log,
    prisma: { migrationJob: { findMany: async () => [{ id: OLD_JOB, status: "completed" }] } },
  }), cmd => cmd.startsWith("pgrep") ? ok(leftovers.split("\n")[0]) : undefined)
  inline("orphan-vm-status", `${WARM}orphan-cleanup.ts`, "`qm status ${Number(a.vmid)} 2>&1`", "qm status 105 2>&1")
  inline("orphan-rbd-showmapped", `${WARM}orphan-cleanup.ts`, '"rbd showmapped --format json 2>/dev/null"', "rbd showmapped --format json 2>/dev/null")

  // ── Target volumes ──
  inline("volume-alloc", "lib/migration/pvesm-alloc.ts", "`pvesm alloc ${shellEscape(targetStorage)} ${targetVmid} ${shellEscape(name)} ${sizeKB} --format raw 2>&1`", `pvesm alloc ${q("local-lvm")} 105 ${q("vm-105-disk-0")} 10485760 --format raw 2>&1`)
  inline("volume-path", "lib/migration/pvesm-alloc.ts", "`pvesm path ${shellEscape(volumeId)} 2>/dev/null`", `pvesm path ${q("local-lvm:vm-105-disk-0")} 2>/dev/null`)
  inline("volume-path-diag", "lib/migration/pvesm-alloc.ts", "`pvesm path ${shellEscape(volumeId)} 2>&1`", `pvesm path ${q("local-lvm:vm-105-disk-0")} 2>&1`)
  inline("rbd-map", "lib/migration/pvesm-alloc.ts", "`rbd map ${shellEscape(rbdSpec)} 2>&1`", `rbd map ${q("ceph-pool/vm-105-disk-0")} 2>&1`)
  inline("rbd-device-map", "lib/migration/pvesm-alloc.ts", "`rbd device map ${shellEscape(rbdSpec)} 2>&1`", `rbd device map ${q("ceph-pool/vm-105-disk-0")} 2>&1`)
  inline("target-discard", `${WARM}target-provision.ts`, "`blkdiscard ${shellEscape(dev)} 2>/dev/null || true`", `blkdiscard ${q(VOL)} 2>/dev/null || true`)
  inline("target-discard-zvol", `${WARM}target-provision.ts`, "`blkdiscard ${shellEscape(dev)} 2>/dev/null || true`", `blkdiscard ${q(VOL2)} 2>/dev/null || true`)
  inline("target-discard-rbd", `${WARM}target-provision.ts`, "`blkdiscard ${shellEscape(dev)} 2>/dev/null || true`", `blkdiscard ${q("/dev/rbd3")} 2>/dev/null || true`)
  inline("target-zero", `${WARM}target-provision.ts`, "buildThickZeroScript(dev, { rateLimitMBps })", buildThickZeroScript(VOL, { rateLimitMBps: 0 }), true)
  inline("target-zero-capped", `${WARM}target-provision.ts`, "buildThickZeroScript(dev, { rateLimitMBps })", buildThickZeroScript(VOL, { rateLimitMBps: 50 }), true)

  // ── VDDK reader ──
  await record("vddk-reader", `${WARM}vddk-reader.ts`, () => startVddkReader("c1", NODE, VDDK, "p'w d", { intervalMs: 0 }), readerNode)
  await record("vddk-reader-no-snapshot", `${WARM}vddk-reader.ts`, () => startVddkReader("c1", NODE, { ...VDDK, snapshot: undefined }, "secret", { intervalMs: 0 }), readerNode)
  await record("vddk-reader-capped", `${WARM}vddk-reader.ts`, () => startVddkReader("c1", NODE, { ...VDDK, initialRateMbps: 50 }, "secret", { intervalMs: 0 }), readerNode)
  await record("vddk-reader-no-socket", `${WARM}vddk-reader.ts`, () => startVddkReader("c1", NODE, VDDK, "secret", { intervalMs: 0, maxAttempts: 1 }))
  await record("vddk-reader-refused", `${WARM}vddk-reader.ts`, () => startVddkReader("c1", NODE, VDDK, "secret", { intervalMs: 0 }),
    cmd => cmd.startsWith("test -S") ? ok("EXISTS") : cmd.includes("nbd-client -unix") ? { success: false, output: "NBD_SERVER_REFUSED: x" } : undefined)
  const handle = { nbdDev: NBD, sock: SOCK, pwFile: VDDK.passwordFile, logFile: `${SOCK}.log` }

  await record("vddk-reader-log", `${WARM}vddk-reader.ts`, () => withReaderLog("c1", NODE, handle, new Error("dd: Input/output error")))
  await record("vddk-reader-stop", `${WARM}vddk-reader.ts`, () => stopVddkReader("c1", NODE, handle))
  inline("vddk-job-sweep", `${WARM}warm-pipeline.ts`, "buildJobReaderSweepCmd(jobId)", buildJobReaderSweepCmd(JOB)!)
  inline("copy-rate", `${WARM}copy-rate-governor.ts`, "buildRateFileWriteCmd(a.sock, next.mbps)", buildRateFileWriteCmd(SOCK, 50))
  add("copy-rate-unlimited", `${WARM}copy-rate-governor.ts`, buildRateFileWriteCmd(SOCK, 0))

  // ── Copy ──
  inline("apply", `${WARM}apply.ts`, "executeSSH(connectionId, nodeIp, script, applyTimeoutMs(bytes), {",
    buildApplyScripts(NBD, VOL, [{ offset: 0, length: 4194304 }, { offset: 1073741824, length: 1048576 }], 10737418240)[0], true)
  inline("apply-stop", `${WARM}apply.ts`, "buildStopCopyCmd([nbdDev])", buildStopCopyCmd([NBD]))
  inline("apply-end", `${WARM}apply.ts`, "buildEndCopyCmd(dev)", buildEndCopyCmd(VOL))
  add("apply-end-zvol", `${WARM}apply.ts`, buildEndCopyCmd(VOL2))
  add("apply-end-rbd", `${WARM}apply.ts`, buildEndCopyCmd("/dev/rbd3"))
  add("apply-end-plus", `${WARM}apply.ts`, buildEndCopyCmd("/dev/vg+a/vm-105-disk-0"))
  add("node-boot", `${WARM}node-boot.ts`, NODE_BOOT_CMD)
  await record("checksum-scan", `${WARM}checksum-detector.ts`, () => detectChangedExtentsByChecksum("c1", NODE, NBD, VOL, 4194304, 8388608, { inactivityMs: 60_000 }))
  inline("checksum-stop", `${WARM}checksum-detector.ts`, "buildStopCopyCmd([srcDevice, dstDevice])", buildStopCopyCmd([NBD, VOL]))
  await record("checksum-first-block-source", `${WARM}checksum-detector.ts`, () => scanBlockChecksums("c1", NODE, NBD, 268435456, 1))
  await record("checksum-first-block-target", `${WARM}checksum-detector.ts`, () => scanBlockChecksums("c1", NODE, VOL, 268435456, 1))

  // ── Integrity check ──
  const settings = { enabled: true, regionCount: 1, regionSizeMiB: 4 }

  await record("integrity", "lib/migration/integrity.ts", () => verifyDiskIntegrity({
    connectionId: "c1", nodeIp: NODE, diskIndex: 0, diskLabel: "Disk 1", capacityBytes: 10737418240, settings, log,
    source: { kind: "raw", path: NBD }, target: { kind: "raw", path: VOL }, exec: executeSSH,
  } as Parameters<typeof verifyDiskIntegrity>[0]))
  add("integrity-zvol", "lib/migration/integrity.ts", buildRegionHashScript({ kind: "raw", path: VOL2 }, [REGION]))
  add("integrity-qcow2-check", "lib/migration/integrity.ts", buildQemuImgCheckCmd("/var/lib/vz/images/105/vm-105-disk-0.qcow2"))
  add("integrity-qcow2-info", "lib/migration/integrity.ts", buildQemuImgInfoCmd("/var/lib/vz/images/105/vm-105-disk-0.qcow2", "qcow2"))
  add("integrity-fault-hook", "lib/migration/integrity.ts", buildFaultInjectCmd({ kind: "raw", path: VOL }, REGION)!)

  // ── Guest conversion at cutover ──
  await record("conversion", `${WARM}guest-conversion.ts`, () => convertGuestAtCutover({ ...conversion, nics: [{ mac: "BC:24:11:00:00:01", names: ["ens192"] }] }), conversionNode())
  await record("conversion-windows", `${WARM}guest-conversion.ts`, () => convertGuestAtCutover({ ...conversion, isWindows: true, guestOs: "Microsoft Windows Server 2022 (64-bit)", devices: [VOL, VOL2] }), conversionNode())
  await record("conversion-commit-failed", `${WARM}guest-conversion.ts`, () => convertGuestAtCutover(conversion), conversionNode({ commit: "failed 0" }))
  // No operating system found: the report of the read-only probe is read back (#1602).
  await record("conversion-no-root", `${WARM}guest-conversion.ts`, () => convertGuestAtCutover({ ...conversion, isWindows: true }),
    conversionNode({ exit: "1", log: msg("error", "inspection could not detect the source guest (or physical machine). No root device found in this operating system image.") }))
  let polls = 0

  await record("conversion-cancelled", `${WARM}guest-conversion.ts`, () => convertGuestAtCutover({ ...conversion, isCancelled: () => ++polls > 1 }), conversionNode())

  // Cold virt-v2v runs leave the same helper behind: one shape for both engines.
  inline("v2v-conversion-sweep", "lib/migration/v2v-pipeline.ts", "conversionSweepCommand(outputDir), undefined", conversionSweepCommand(`/tmp/v2v-${JOB}`))

  // ── Migration test (boots a copy on overlays) ──
  const overlays = ["/var/lib/vz/images/105/vm-105-test-0.qcow2", "/var/lib/vz/images/105/vm-105-test-1.qcow2"]

  await record("test-conversion", `${WARM}guest-conversion.ts`, () => convertGuestForTest({ ...conversion, devices: [VOL, VOL2], overlayPaths: overlays }), conversionNode())
  inline("test-overlay-paths", `${WARM}migration-test.ts`, "volids.map(v => `pvesm path ${shellEscape(v)}`).join(\" && \")", [`pvesm path ${q("local:105/vm-105-test-0.qcow2")}`, `pvesm path ${q("local:105/vm-105-test-1.qcow2")}`].join(" && "))
  inline("test-overlay-create", `${WARM}migration-test.ts`, "buildOverlayScript(t.devices, overlays)", buildOverlayScript([VOL, VOL2], overlays))
  inline("test-overlay-space", `${WARM}migration-test.ts`, "`du -B1 -c ${overlays.map(p => shellEscape(p)).join(\" \")} 2>/dev/null | tail -n1 | cut -f1; df -B1 --output=avail ${shellEscape(dir)} | tail -n1`",
    `du -B1 -c ${overlays.map(p => q(p)).join(" ")} 2>/dev/null | tail -n1 | cut -f1; df -B1 --output=avail ${q("/var/lib/vz/images/105")} | tail -n1`)
  inline("test-overlay-remove", `${WARM}migration-test.ts`, "`rm -f ${overlays.map(p => shellEscape(p)).join(\" \")}`", `rm -f ${overlays.map(p => q(p)).join(" ")}`)
  inline("test-overlay-rmdir", `${WARM}migration-test.ts`, "`rmdir --ignore-fail-on-non-empty ${dirs.map(d => shellEscape(d)).join(\" \")}`", `rmdir --ignore-fail-on-non-empty ${q("/var/lib/vz/images/105")}`)

  // ── End of a migration ──
  inline("finish-rbd-unmap", `${WARM}finish.ts`, "`rbd unmap ${shellEscape(v.devicePath)} 2>/dev/null`", `rbd unmap ${q("/dev/rbd3")} 2>/dev/null`)
  inline("finish-volume-free", `${WARM}finish.ts`, "`pvesm free ${shellEscape(v.volumeId)} 2>/dev/null`", `pvesm free ${q("local-lvm:vm-105-disk-0")} 2>/dev/null`)

  // ── XCP-ng source ──
  await record("xcpng-preflight", `${WARM}xcpng-node-preflight.ts`, () => checkNbdNodePreflight("c1", NODE))
  await record("xapi-reader", `${WARM}xapi-reader.ts`, () => startXapiReader("c1", NODE, XAPI, { intervalMs: 0 }), readerNode)
  await record("xapi-reader-capped", `${WARM}xapi-reader.ts`, () => startXapiReader("c1", NODE, { ...XAPI, initialRateMbps: 50 }, { intervalMs: 0 }), readerNode)
  await record("xapi-reader-no-socket", `${WARM}xapi-reader.ts`, () => startXapiReader("c1", NODE, XAPI, { intervalMs: 0, maxAttempts: 1 }))
  await record("xapi-reader-stop", `${WARM}xapi-reader.ts`, () => stopXapiReader("c1", NODE, { nbdDev: NBD, sock: XSOCK, logFile: `${XSOCK}.log`, caDir: `${XSOCK}.ca` }))
  await record("xapi-extents", `${WARM}xapi-reader.ts`, () => readAllocatedExtents("c1", NODE, XSOCK, 10737418240))
}

describe("warm commands offered to the orchestrator", () => {
  beforeAll(build)

  it("match the corpus the orchestrator replays against its allowlist", () => {
    const text = `${JSON.stringify({ about: "Generated by orchestrator-corpus.test.ts from the warm engine. Do not edit: regenerate, then copy to the orchestrator (internal/api/testdata/warm_ssh_corpus.json).", commands: entries }, null, 2)}\n`

    if (process.env.UPDATE_WARM_CORPUS) writeFileSync(CORPUS, text)
    expect(readFileSync(CORPUS, "utf8"), "a warm command changed: see the top of this file").toBe(text)
  })

  it("has every SSH call site of the warm engine in scope", () => {
    // A call site added to a warm file changes its count in the manifest: say
    // here which scenario records its command, or why it sends none of its own.
    const covered: Record<string, number> = {
      "apply.ts": 3, "checksum-detector.ts": 2, "conversion-space.ts": 1, "copy-rate-governor.ts": 1, "finish.ts": 2, "guest-conversion-node.ts": 1,
      "guest-conversion.ts": 1, "migration-test.ts": 3, "nfc-reachability.ts": 1, "node-boot.ts": 1, "orphan-cleanup.ts": 2, "orphan-readers.ts": 2,
      "target-provision.ts": 2, "vddk-preflight.ts": 1, "vddk-provision.ts": 1, "vddk-reader.ts": 7, "warm-pipeline.ts": 2,
      "xapi-reader.ts": 6, "xcpng-node-preflight.ts": 1,
    }
    const actual = Object.fromEntries(Object.entries(manifest.files).filter(([f]) => f.startsWith(WARM)).map(([f, n]) => [f.slice(WARM.length), n]))

    expect(actual).toEqual(covered)
  })

  it("names each command once", () => {
    expect(new Set(entries.map(e => e.id)).size).toBe(entries.length)
  })
})
