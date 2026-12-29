/**
 * virt-v2v migration pipeline (vCenter / Hyper-V / Nutanix -> Proxmox VE)
 *
 * Flow:
 * 1. Preflight checks (SSH, virt-v2v installed)
 * 2. Prepare credentials (password file on target node)
 * 3. Create VM shell on Proxmox via API
 * 4. Execute virt-v2v on the target node (converts + downloads to /tmp; on a
 *    file-based target storage the converted disks are written straight into a
 *    staging directory on that storage, #292)
 * 5. Parse output XML to configure the VM
 * 6. Import converted disks into Proxmox storage (adopt-by-rename when they
 *    were staged on the storage itself, `qm disk import` / block write otherwise)
 * 7. Cleanup temp files, optionally start VM
 *
 * virt-v2v runs ON the Proxmox node itself (it connects to the source hypervisor).
 * ProxCenter orchestrates via SSH commands + PVE API.
 */

import { getTenantPrisma } from "@/lib/tenant"
import { startOperatorSignalWatch, stopOperatorSignalWatch } from "@/lib/migration/operator-signals"
import { decryptSecret } from "@/lib/crypto/secret"
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { reserveTargetVmid } from "./reserve-target-vmid"
import { releaseVmids } from "./vmid-reservation"
import { isFileBasedStorage } from "@/lib/proxmox/storage"
import { executeSSH, shellEscape } from "@/lib/ssh/exec"
import { assertAbsPath } from "@/lib/ssh/validate"
import { authorizedKeysDeployCommand, authorizedKeysRevokeCommand, curlConfigQuoted, detachedProcessGroupCommand, esxiKeyLoginProbeCommand, parseBackgroundPid, sshpassEsxiCommand, esxiPasswordStdin, stopProcessGroupCommand } from "./remote-commands"
import { HyperVClient } from "@/lib/hyperv/client"
import { assertHypervDiskPaths, hypervJobMountRoot, resolveHypervDiskPaths } from "./hyperv-disks"
import { applySourceSizing, hypervSourceSizing, nutanixSourceSizing, type SourceSizing } from "./source-sizing"
import { ntfsCompressionPluginCheckCommand, ntfsCompressionPluginInstallScript } from "./ntfs-compression-plugin"
import { downloadProxyPrefix } from "./node-downloads"
import { readNodeDownloadProxy } from "./node-download-proxy"
import { resolveNodeSshEndpoint } from "@/lib/ssh/node-endpoint"
import { parseV2vLine, calculateOverallProgress } from "./v2v-progress"
import { parseV2vXml, buildPveCreateParams } from "./v2vConfigMapper"
import { toPveVmName } from "./pveVmName"
import { describeOverrides, diskDriveOptions, buildNetValue, resolveNicTarget, targetNicMac, applyHardwareOverrides, planDiskTargets, planStorages, describeDiskPlan, type MigrationDiskMapping, type MigrationHardwareOverrides, type MigrationNicMapping, type MigrationNetworkMapEntry, type MigrationDiskOptions } from "./target-overrides"
import { planV2vImports, v2vDiskSlot } from "./v2v-disk-targets"
import type { V2vVmConfig } from "./v2vConfigMapper"
import { allocateAndMapBlockVolume, nextFreeDiskName, type AllocatedVolume } from "./pvesm-alloc"
import { adoptImportAndAttachFileVolume } from "./adopt-file-volume"
import { convertDisksToQcow2 } from "./qcow2-convert"
import { markConversionCommand, conversionSweepCommand } from "./conversion-sweep"
import { startMigratedVm } from "./start-migrated-vm"
import { runVcenterNfcExport } from "./nfc-export"
import { resolveNfcConcurrency, serializeByKey } from "./nfc-progress"
// SOAP session, inventory, snapshot and power calls for the vCenter path. The
// disk transfer itself is the NFC (HttpNfcLease) export in ./nfc-export:
// vpx://+HTTPS /folder/ downloads are broken for vSAN because vSAN VMDK
// descriptors reference vsan:// URIs that only ESXi's internal filesystem
// layer can resolve, while the NFC service is vSAN-aware, the same way ovftool
// extracts vSAN-backed VMs.
import {
  soapLogin,
  soapLogout,
  soapGetVmConfig,
  parseVmConfig,
  soapNameDistributedNics,
  soapCreateSnapshot,
  soapRemoveSnapshot,
  SNAPSHOT_REMOVE_TERMINAL_TIMEOUT_MS,
  soapGetSnapshotQuiesced,
  soapPowerOffVm,
} from "@/lib/vmware/soap"
import type { SoapSession, EsxiVmConfig, EsxiDiskInfo } from "@/lib/vmware/soap"
import { pveSetVmConfig, destroyPveVm } from "./pve-vm-config"
import { withKeptNote } from "@/lib/proxmox/unreferencedDisks"
import { startJobHeartbeat } from "./job-heartbeat"
import { MIGRATION_CPU_TYPE_DEFAULT } from "./cpu-type"
import { sanitizeV2vRoot, planV2vRootRetry } from "./v2v-root-select"
import type { V2vRootCandidate } from "./v2v-root-select"
import { formatSshEndpoint, type SshTarget } from '@/lib/ssh/node-endpoint-core'
import { verifyDiskIntegrity, verifyConvertedImage, faultInjectionFromEnv } from "./integrity"
import { resolveIntegritySettings } from "./integrity-target"
import { tpmstate0Param, vtpmPreflightWarning, vtpmCreatedLine } from "./vtpm"
import { el10InspectionWarning } from "./el10-check"
import { esxiHostKeyFailure, esxiHostKeyProbeCommand, esxiStrictSshConfigLines, esxiStrictSshOptions, knownHostsNames, loadEsxiHostTrust, stageEsxiKnownHosts } from "./esxi-host-trust"
import { windowsOnlineDisksCommand, windowsOnlineDisksFailed, windowsOnlineDisksScheduled } from "./windows-online-disks"
import { stageUnconvertedDisks, unconvertedNicModel, unconvertedVmConfig } from "./unconverted-import"
import { efiDiskValue, isWindowsVm as isWindowsSource } from "./configMapper"
import { isInspectionFailure, runInspectionProbe } from "./inspection-probe"
import { checkSystemDriveSpace, lowGuestSpaceCause } from "./guest-space"
import { describeReportedDrive, reportedSystemDrive, type GuestDiskUsage } from "./guest-space-report"
import { conversionTimeoutMs, diskCopyTimeoutMs } from "./disk-copy-timeout"
import { freshVolumeReadsAsZero } from "./fresh-volume-zero"
import { diskFormatOf, isStandaloneQcow2, isStandaloneVmdk, qcow2InfoCommand, vmdkInfoCommand } from "./disk-format"

type MigrationStatus = "pending" | "preflight" | "creating_vm" | "transferring" | "configuring" | "converting_disks" | "completed" | "failed" | "cancelled"

export interface V2vMigrationConfig {
  sourceConnectionId: string
  sourceVmId: string
  sourceVmName: string
  sourceType: "vcenter" | "hyperv" | "nutanix" | "esxi-direct"
  /**
   * Guest conversion (#1575), vCenter source only: `false` imports the
   * downloaded disks as they are, without virt-v2v, for a guest virt-v2v
   * refuses (dirty NTFS) or that must not be modified. Absent means on.
   */
  convertGuest?: boolean
  targetConnectionId: string
  targetNode: string
  targetStorage: string
  networkBridge: string
  /**
   * Optional 802.1Q VLAN tag (1-4094) appended to every NIC in the created
   * PVE VM as `tag=N`. When unset the NIC is untagged (access on the bridge's
   * native VLAN). Source VMware/Hyper-V/Nutanix portgroup VLAN metadata is not
   * imported automatically: the user picks the tag in the migration dialog.
   */
  vlanTag?: number
  startAfterMigration: boolean
  /**
   * Convert the migrated data disks to qcow2 after the migration (one `move_disk`
   * per disk on the same storage), so they can take Proxmox snapshots on a
   * snapshot-as-volume-chain LVM storage (#595). Opt-in, default false; the
   * conversion can never fail the migration.
   */
  convertDisksToQcow2?: boolean
  /**
   * CPU type of the created VM (roadmap#24). One of MIGRATION_CPU_TYPES, validated
   * by the route; absent means the Proxmox default, x86-64-v2-AES.
   */
  cpuType?: string
  /** Operator hardware overrides of the created VM (#317): cores, sockets, memory. */
  hardware?: MigrationHardwareOverrides
  /** Per-source-NIC target bridge, VLAN tag and model (#317); unmapped NICs use networkBridge. */
  nics?: MigrationNicMapping[]
  /** Bulk network table (ui#1333): source port group to target bridge. */
  networkMap?: MigrationNetworkMapEntry[]
  /** "regenerate": Proxmox assigns every NIC without its own MAC choice a new MAC (ui#1330). */
  macPolicy?: "regenerate"
  /** Profile of the target disks (ui#1331); absent options take the defaults. */
  diskOptions?: MigrationDiskOptions
  /** Per-source-disk target storage or exclusion (#317, lot 2); unmapped disks use targetStorage. */
  disks?: MigrationDiskMapping[]
  /** vCenter datacenter name (libvirt vpx URI: vpx://VC/{datacenter}/...). Required for vcenter source. */
  vcenterDatacenter?: string
  /**
   * vCenter cluster name when the source ESXi host is part of a ClusterComputeResource.
   * When set, the libvirt vpx URI becomes vpx://VC/DC/host/{cluster}/{host}, which is
   * required for vSAN clusters and any other clustered ESXi setup. Omit for standalone hosts.
   */
  vcenterCluster?: string
  /** ESXi host name as registered in vCenter (FQDN or short name). Required for vcenter source. */
  vcenterHost?: string
  diskPaths?: string[]  // For Nutanix/Hyper-V disk-based mode
  tempStorage?: string  // Custom temp directory for virt-v2v output (default: /tmp)
  /**
   * "cold": power off source before NFC export (today's default).
   * "live": take a snapshot of the running source VM, NFC export from the
   *   snapshot (VM stays up during transfer), power off source + remove the
   *   snapshot just before virt-v2v conversion. Downtime = convert + import
   *   + boot on Proxmox (minutes), instead of the full transfer window.
   *   Only supported for vcenter source; hyperv/nutanix ignore this field.
   */
  migrationType?: "cold" | "live"
  /**
   * POSIX VMX path on the source ESXi host for sourceType="esxi-direct".
   * Example: "/vmfs/volumes/Datastore/MyVM/MyVM.vmx".
   * Resolved server-side by the API route from SOAP `config.files.vmPathName`
   * (format: "[Datastore] MyVM/MyVM.vmx") before dispatching to this pipeline.
   */
  vmxPath?: string
  /**
   * ESXi host (FQDN or IP) for the ssh:// input URI used in esxi-direct mode.
   * Parsed from the source connection's baseUrl. virt-v2v connects with
   * `-i vmx -it ssh ssh://<user>@<host>/<vmxPath>`.
   */
  esxiHost?: string
  /** esxi-direct: the guest's free space the dispatcher read from VMware Tools (discussion 1657). */
  guestDisks?: GuestDiskUsage[]
  /**
   * User-supplied target VMID. When set, used directly instead of
   * `/cluster/nextid`; PVE rejects the create call if it's already taken.
   * The race-tolerant create loop further down keeps next-free behavior
   * when this is undefined; with a user pick we fail fast on conflict
   * instead of silently allocating a different ID.
   */
  targetVmid?: number
  /**
   * Root filesystem to convert, passed to virt-v2v as `--root <value>`.
   *
   * Only needed for guests whose inspection finds several bootable roots, where
   * the automatic selection cannot decide (a genuine dual-boot guest). Values
   * are the device names virt-v2v itself printed in the failed job's log, e.g.
   * `/dev/system/root`. Left unset, the pipeline runs virt-v2v with its default
   * inspection and, if virt-v2v asks which root to use, retries once with the
   * single non-snapshot candidate (see ./v2v-root-select).
   */
  v2vRoot?: string
  /**
   * Disks downloaded at once over NFC on the vCenter path (#807), the
   * migration dialog's "Parallel disk downloads" slider, 1 to 8. Unset means
   * the default of 2.
   */
  nfcConcurrency?: number
}

interface LogEntry {
  ts: string
  msg: string
  level: "info" | "success" | "warn" | "error"
}

/** Type and path of a target storage, resolved once per storage a job writes to (#317, lot 2). */
interface TargetStorageInfo {
  type: string
  isFileBased: boolean
  /** Root of a file-based storage (`<path>/images/<vmid>` holds the volumes); unused for a block storage. */
  path: string
}

let cancelledJobs = new Set<string>()
const jobPrisma = new Map<string, any>()

function getPrismaForJob(jobId: string) {
  return jobPrisma.get(jobId)
}

export function cancelV2vMigrationJob(jobId: string) {
  cancelledJobs.add(jobId)
}

/**
 * Root filesystem an operator picked for a job parked on the multi-boot gate,
 * keyed by job id. This set is only the fast path: the route handler running
 * in this very module instance fills it directly, and the signal mirror fills
 * it from the job row for every other case, which is the common one (a route
 * compiled after the pipeline started holds a different copy of this module).
 * A process restart still loses the parked job, which the orphan sweep fails
 * like any other in-flight job.
 */
const rootChoiceRequests = new Map<string, string>()

/** `currentStep` a job carries while it waits for the operator's pick. */
export const V2V_AWAITING_ROOT_CHOICE_STEP = "awaiting_root_choice"

/**
 * Deliver an operator's pick to a parked job. Returns false when the value does
 * not look like a device name, so the caller can answer 400 instead of leaving
 * the job waiting on a value that would never be used.
 */
export function requestV2vRootChoice(jobId: string, rootDevice: string): boolean {
  const clean = sanitizeV2vRoot(rootDevice)
  if (!clean) return false
  rootChoiceRequests.set(jobId, clean)
  return true
}

/** Test seam: what the registry currently holds for a job. */
export function __getRequestedRootForTest(jobId: string): string | undefined {
  return rootChoiceRequests.get(jobId)
}

/**
 * How long a job may stay parked waiting for a decision. Same two hours as the
 * warm cutover gate, and for the same reason: a parked cold job holds its
 * downloaded VMDKs on the node's temp storage, which can be hundreds of GB.
 * On expiry the job fails and the normal cleanup frees them.
 */
const ROOT_CHOICE_GATE_TIMEOUT_MS = Number(process.env.V2V_ROOT_CHOICE_TIMEOUT_MS) || 2 * 60 * 60 * 1000
const ROOT_CHOICE_POLL_MS = 3000
/** virt-customize boots its own appliance: well past executeSSH's 30 s default on a busy node. */
const V2V_CUSTOMIZE_TIMEOUT_MS = 10 * 60 * 1000

async function updateJob(id: string, status: MigrationStatus, extra: Record<string, any> = {}) {
  const prisma = getPrismaForJob(id)
  const data: any = {
    status,
    currentStep: status,
    ...(status === "completed" ? { completedAt: new Date() } : {}),
    ...extra,
  }
  await prisma.migrationJob.update({ where: { id }, data })
}

// Appends are serialised per job: the log is a JSON column rewritten whole on
// every line, and the NFC downloads of one job run in parallel (#807).
const appendLog = serializeByKey(async (id: string, msg: string, level: LogEntry["level"] = "info") => {
  const prisma = getPrismaForJob(id)
  const job = await prisma.migrationJob.findUnique({ where: { id }, select: { logs: true, progress: true } })
  const logs: LogEntry[] = (job?.logs as LogEntry[] | null) ?? []
  logs.push({ ts: new Date().toISOString(), msg, level, progress: job?.progress ?? 0 } as any)
  await prisma.migrationJob.update({ where: { id }, data: { logs } })
})

function isCancelled(jobId: string): boolean {
  return cancelledJobs.has(jobId)
}

/**
 * Park the job until an operator picks which system to convert, and return
 * their pick. Returns null when the gate expires, so the caller falls through
 * to the normal failure path, which reports the candidate list. Throws only if
 * the job is cancelled meanwhile.
 *
 * Parking instead of failing is the whole point on the vCenter path: the disks
 * are already downloaded on the node, so failing here would cost the entire
 * transfer again on the next attempt, five hours for the guest in #738.
 *
 * The status stays `converting_disks` and only `currentStep` changes, following
 * the force-power-off gate of the warm pipeline: no new status value means
 * nothing to teach to the dashboards, the progress bars or the task list.
 */
async function awaitOperatorRootChoice(
  jobId: string,
  candidates: V2vRootCandidate[],
  opts: { pollMs?: number; timeoutMs?: number } = {},
): Promise<string | null> {
  const pollMs = opts.pollMs ?? ROOT_CHOICE_POLL_MS
  const timeoutMs = opts.timeoutMs ?? ROOT_CHOICE_GATE_TIMEOUT_MS
  const allowed = new Set(candidates.map(c => c.device))
  // Drop any stale pick from an earlier gate on the same job.
  rootChoiceRequests.delete(jobId)

  const prisma = getPrismaForJob(jobId)
  const row = await prisma.migrationJob.findUnique({ where: { id: jobId }, select: { config: true } })
  const config = (row?.config as Record<string, any> | null) ?? {}
  await prisma.migrationJob.update({
    where: { id: jobId },
    data: {
      // The UI builds its dialog from this list, and the route validates the
      // submitted value against it. Kept on the existing config JSON so this
      // gate needs no schema change.
      config: {
        ...config,
        v2vRootCandidates: candidates.map(c => ({ device: c.device, description: c.description })),
      },
      currentStep: V2V_AWAITING_ROOT_CHOICE_STEP,
    },
  })
  const hours = Math.round(timeoutMs / 3600000)
  await appendLog(
    jobId,
    `Waiting up to ${hours}h for an operator to choose which system to convert. The downloaded ` +
    `disks are kept meanwhile, so the choice resumes the conversion without transferring again.`,
    "warn",
  )

  const start = Date.now()
  while (true) {
    if (isCancelled(jobId)) {
      rootChoiceRequests.delete(jobId)
      throw new Error("Migration cancelled")
    }
    const picked = rootChoiceRequests.get(jobId)
    if (picked) {
      rootChoiceRequests.delete(jobId)
      if (!allowed.has(picked)) {
        // The route validates against the same list, so this only happens if the
        // two disagree. Ignore it rather than convert a system nobody offered.
        await appendLog(jobId, `Ignoring root filesystem "${picked}": not one of the candidates offered for this job.`, "warn")
        continue
      }
      await updateJob(jobId, "converting_disks")
      await appendLog(jobId, `Operator chose ${picked}. Resuming the conversion with --root, no new transfer needed.`)
      return picked
    }
    if (Date.now() - start > timeoutMs) {
      rootChoiceRequests.delete(jobId)
      await appendLog(
        jobId,
        `No choice received after ${hours}h. Giving up so the downloaded disks stop occupying the node's temp storage.`,
        "warn",
      )
      return null
    }
    await new Promise(r => setTimeout(r, pollMs))
  }
}

/**
 * Test seam: the command builder is internal, but the exact flags it emits are
 * a contract with virt-v2v, and `--root` in particular decides whether the
 * conversion can run unattended at all (#738).
 */
export function __buildV2vCommandForTest(...args: Parameters<typeof buildV2vCommand>) {
  return buildV2vCommand(...args)
}

/** Test seam for the gate, which is otherwise only reachable through a full run. */
export const __awaitOperatorRootChoiceForTest = awaitOperatorRootChoice

/** Test seam: bind the prisma client the job helpers resolve for a job id. */
export function __setJobPrismaForTest(jobId: string, prisma: any) {
  if (prisma) jobPrisma.set(jobId, prisma)
  else jobPrisma.delete(jobId)
}

/** Test seam: arm or clear the cancel flag without going through a route. */
export function __setCancelledForTest(jobId: string, cancelled: boolean) {
  if (cancelled) cancelledJobs.add(jobId)
  else cancelledJobs.delete(jobId)
}

/** Wait for a PVE task to complete */
async function waitForPveTask(
  conn: { baseUrl: string; apiToken: string; insecureDev: boolean; id: string },
  node: string,
  upid: string,
  timeoutMs = 300000
): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const status = await pveFetch<any>(
      conn,
      `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`
    )
    if (status?.status === "stopped") {
      if (status.exitstatus === "OK") return
      throw new Error(`PVE task failed: ${status.exitstatus || "unknown error"}`)
    }
    await new Promise(r => setTimeout(r, 3000))
  }
  throw new Error(`PVE task timed out after ${timeoutMs / 1000}s`)
}

/**
 * XML-escape a string for safe embedding in a libvirt domain XML attribute
 * or element body. The VM name, file paths, and other user-derived fields
 * go through here so a VM named `Foo & <Bar>` doesn't break the descriptor.
 */
function xmlEscape(s: string): string {
  return s.replaceAll(/[<>&"']/g, c => (
    c === "<" ? "&lt;" :
    c === ">" ? "&gt;" :
    c === "&" ? "&amp;" :
    c === '"' ? "&quot;" :
    "&apos;"
  ))
}

/**
 * Build a minimal libvirt domain XML describing disks that are on the node
 * (downloaded VMDKs, Hyper-V disks of several formats) so virt-v2v can ingest
 * them as a single multi-disk VM via `-i libvirtxml`.
 *
 * We include only the fields virt-v2v actually reads:
 *   - name / uuid: identify the domain
 *   - memory / vcpu: passed through to the output domain
 *   - os/type: tells virt-v2v to treat this as HVM (standard for vSphere VMs)
 *   - boot: "hd" so virt-v2v knows to look for a boot sector on the disks
 *   - disks: driver=qemu type=<format> + source file + target dev=sd{a,b,c...}
 *
 * We deliberately don't include NICs, controllers, or graphics devices: they
 * wouldn't survive the conversion anyway (virt-v2v rewrites them based on
 * the target hypervisor profile) and would just add noise + validation risk.
 * The real NIC metadata comes from sourceVmwareConfig and is injected into
 * the Proxmox VM config in Phase 5, not here.
 */
function buildSynthesizedLibvirtXml(
  vmName: string,
  memoryMB: number,
  vcpus: number,
  diskFilePaths: string[],
): string {
  const nameEsc = xmlEscape(vmName || "proxcenter-v2v-vm")
  // target dev letters sda, sdb, sdc, ..., sdz — beyond 26 disks we'd need
  // sdaa/sdab but no real VM ever has that many. Cap defensively.
  const maxDisks = Math.min(diskFilePaths.length, 26)
  const diskNodes = diskFilePaths.slice(0, maxDisks).map((p, i) => {
    const dev = `sd${String.fromCodePoint(0x61 + i)}` // 0x61 = 'a'
    return (
      `    <disk type='file' device='disk'>\n` +
      `      <driver name='qemu' type='${diskFormatOf(p)}'/>\n` +
      `      <source file='${xmlEscape(p)}'/>\n` +
      `      <target dev='${dev}' bus='scsi'/>\n` +
      `    </disk>`
    )
  }).join("\n")

  return (
    `<domain type='kvm'>\n` +
    `  <name>${nameEsc}</name>\n` +
    `  <memory unit='MiB'>${Math.max(128, Math.round(memoryMB))}</memory>\n` +
    `  <vcpu>${Math.max(1, vcpus)}</vcpu>\n` +
    `  <os>\n` +
    `    <type arch='x86_64'>hvm</type>\n` +
    `    <boot dev='hd'/>\n` +
    `  </os>\n` +
    `  <devices>\n` +
    `${diskNodes}\n` +
    `  </devices>\n` +
    `</domain>\n`
  )
}

/** SSH budget of the stop command: its 15 s grace plus the connection itself. */
const V2V_STOP_SSH_TIMEOUT_MS = 60_000

/**
 * Launch a virt-v2v command in the background, poll its `--machine-readable`
 * output for progress events, and return the final output + exit status when
 * it completes.
 *
 * Why not just `await executeSSH(command)` synchronously?
 *   - virt-v2v over vpx:// downloads + converts in a single blocking call that
 *     can run for minutes-to-hours; the default 30s SSH timeout kills it.
 *   - Bumping the SSH timeout to "large enough" is arbitrary: 4h is not
 *     enough for 500 GB disks on slow links, and the user sees zero progress
 *     feedback while waiting.
 *   - virt-v2v already emits structured progress events (JSON lines with
 *     `--machine-readable`); we can parse them live if we tail the output.
 *
 * Flow:
 *   1. `mkdir -p` outputDir so virt-v2v's `-os` path exists.
 *   2. `nohup bash -c "<v2v-cmd> > log 2>&1; echo $? > exit"` + capture PID.
 *   3. Poll every ~5s:
 *        - `tail -c 4000 log` → feed to processV2vOutput() for incremental
 *          progress updates (virt-v2v prints [N.N] timestamps + JSON events).
 *        - `cat exit` → "RUNNING" until virt-v2v finishes, then exit code.
 *   4. On exit: read the full log once for diagnostics, clean up marker files,
 *      return SSHResult-shaped object so the caller's error handling doesn't
 *      change.
 *
 * Cancellation: `isCancelled(jobId)` is checked each poll. virt-v2v runs in a
 * process group of its own, and a cancel, the global timeout or a stall stops
 * that whole group (SIGTERM, then SIGKILL after a grace) before the caller's
 * cleanup removes the directories under it. Signalling only the bash wrapper
 * left virt-v2v, its nbdkit readers of the source and nbdcopy running, attached
 * to init, with the source disk open on ESXi (roadmap#217).
 */
async function runVirtV2vWithProgress(
  jobId: string,
  config: V2vMigrationConfig,
  nodeIp: SshTarget,
  v2vCommand: string,
  progressOffset: number,
  progressScale: number,
  /**
   * virt-v2v's output directory when the pipeline stages the conversion on the
   * target storage (#292). Must match the override given to buildV2vCommand:
   * the mkdir, the log/exit marker files and the du/df liveness probes all
   * follow the conversion to where it actually writes.
   */
  outputDirOverride: string | undefined,
  /** Size of all the source disks, 0 when unknown: how long the copy may take. */
  sourceBytes: number,
): Promise<{ success: boolean; output: string; error?: string }> {
  // Request data that reaches node-side commands: only a plain absolute path passes.
  const tempBase = assertAbsPath(config.tempStorage || '/tmp')
  const outputDir = outputDirOverride || `${tempBase}/v2v-${jobId}`
  const logFile = `${outputDir}/v2v.log`
  const exitFile = `${outputDir}/v2v.exit`

  // 1. Ensure the output dir exists. virt-v2v's -o local -os <dir> expects
  //    the directory to be there already (it won't create parents).
  const mkdirResult = await executeSSH(
    config.targetConnectionId,
    nodeIp,
    `mkdir -p ${shellEscape(outputDir)}`, undefined, { op: 'migration.v2v' },
  )
  if (!mkdirResult.success) {
    return { success: false, output: "", error: `Failed to create output dir: ${mkdirResult.error}` }
  }

  // 2. Launch virt-v2v in the background with stdout+stderr merged to a log
  //    file, capturing the exit code to a marker file. The shellEscape on the
  //    whole inner bash -c payload keeps the multi-level quoting sane.
  //    NOTE: the orchestrator SSH allowlist accepts "nohup bash" as a prefix,
  //    so this launch goes through the fast path, not the ssh2 fallback.
  //
  //    stdbuf -oL forces LINE buffering on virt-v2v's stdout. Without this,
  //    redirecting stdout to a file switches libc to block buffering (4 KB)
  //    and we'd only see events after the buffer fills — so the "Setting up
  //    the source" / "Copying disk" messages would appear in a burst at the
  //    very end instead of streaming. `stdbuf` is from coreutils and is
  //    always available on Debian-based Proxmox.
  //    `< /dev/null` makes any prompt fail immediately and deterministically.
  //    virt-v2v asks on stdin when guest inspection finds several bootable
  //    roots (`--root ask` is its default); detached like this it would
  //    otherwise depend on when the SSH channel's stdin happens to close.
  //    See ./v2v-root-select and the automatic retry in the caller.
  //    virt-v2v's passt outlives it: marked before, swept after (./conversion-sweep).
  const innerCmd = `${markConversionCommand(outputDir)}; stdbuf -oL ${v2vCommand} < /dev/null > ${shellEscape(logFile)} 2>&1; RC=$?; ${conversionSweepCommand(outputDir)}; echo $RC > ${shellEscape(exitFile)}`
  const launch = await executeSSH(config.targetConnectionId, nodeIp, detachedProcessGroupCommand(innerCmd), undefined, { op: 'migration.v2v' })
  // The pid leads virt-v2v's process group and lands in the stop command below:
  // anything but digits is a failed launch.
  const pid = parseBackgroundPid(launch.output)
  if (!launch.success || !pid) {
    return { success: false, output: "", error: `Failed to launch virt-v2v: ${launch.error || launch.output}` }
  }
  /** Stop virt-v2v and everything under it; the grace lets it remove its own temporary files. */
  const stopV2v = async () => {
    await executeSSH(config.targetConnectionId, nodeIp, stopProcessGroupCommand(pid), V2V_STOP_SSH_TIMEOUT_MS, { op: 'migration.v2v' }).catch(() => {})
    // passt runs in a session of its own, out of reach of the group's signal.
    await executeSSH(config.targetConnectionId, nodeIp, conversionSweepCommand(outputDir), undefined, { op: 'migration.v2v' }).catch(() => {})
  }
  await appendLog(jobId, `virt-v2v launched in background (PID ${pid}), streaming progress...`, "info")

  // 3. Poll loop: tail log for progress + check exit marker. We tail a small
  //    window (last 4 KB) each cycle; processV2vOutput is idempotent so
  //    re-parsing the same line on a subsequent poll just re-sets the same
  //    progress value, which is a no-op.
  const pollIntervalMs = 5000
  const startedAt = Date.now()
  let loggedNoProgressAt = 0

  // Global timeout and stall detection. virt-v2v has legitimate silent phases
  // (Inspecting / Converting can run several minutes without log output) but
  // if BOTH the log tail and the output dir size stop changing for a long
  // stretch, v2v is stuck (most common cause: the underlying temp filesystem
  // filled up and writes are blocked). Without this, the poll loop runs
  // forever on a dead migration and ties up a worker slot in bulk flows.
  const globalTimeoutMs = Number.parseInt(process.env.V2V_GLOBAL_TIMEOUT_MS || "", 10) || conversionTimeoutMs(sourceBytes)
  const stallTimeoutMs = Number.parseInt(process.env.V2V_STALL_TIMEOUT_MS || "", 10) || 15 * 60 * 1000
  let lastActivitySignatureAt = Date.now()
  let lastActivitySignature = ""

  while (true) {
    if (isCancelled(jobId)) {
      await stopV2v()
      await appendLog(jobId, "virt-v2v stopped on the target node", "info").catch(() => {})
      throw new Error("Migration cancelled")
    }
    await new Promise(r => setTimeout(r, pollIntervalMs))

    // Global timeout: cap how long any single v2v run can occupy the pipeline.
    if (Date.now() - startedAt > globalTimeoutMs) {
      await stopV2v()
      const elapsedH = ((Date.now() - startedAt) / 3600000).toFixed(1)
      return {
        success: false,
        output: "",
        error: `virt-v2v exceeded global timeout (${elapsedH}h). Killed. Override via V2V_GLOBAL_TIMEOUT_MS env var if your VMs legitimately need more time.`,
      }
    }

    // Check if virt-v2v has exited (exit marker file present).
    const exitCheck = await executeSSH(
      config.targetConnectionId,
      nodeIp,
      `cat ${shellEscape(exitFile)} 2>/dev/null || echo RUNNING`, undefined, { op: 'migration.v2v' },
    )
    const exitOut = exitCheck.output?.trim() || "RUNNING"

    // Tail the log for incremental progress, regardless of exit state.
    const tailResult = await executeSSH(
      config.targetConnectionId,
      nodeIp,
      `tail -c 4000 ${shellEscape(logFile)} 2>/dev/null`, undefined, { op: 'migration.v2v' },
    )
    if (tailResult.success && tailResult.output) {
      // processV2vOutput parses each line and updates migrationJob.progress
      // via updateJob(). Running it every poll with the latest tail surfaces
      // progress events (disk copy %, phase transitions) as they happen.
      await processV2vOutput(jobId, tailResult.output, progressOffset, progressScale).catch(() => {})
    }

    if (exitOut !== "RUNNING") {
      const exitCode = Number.parseInt(exitOut, 10)
      // Grab the full log for both the success path (passed to
      // processV2vOutput one last time so nothing is missed) and the failure
      // path (needs the tail for error diagnostics).
      const fullLog = await executeSSH(
        config.targetConnectionId,
        nodeIp,
        `cat ${shellEscape(logFile)} 2>/dev/null`, undefined, { op: 'migration.v2v' },
      )
      const output = fullLog.output || ""
      // Clean up the control files. We leave the outputDir itself for the
      // subsequent import phases — it holds the converted disks + XML.
      await executeSSH(
        config.targetConnectionId,
        nodeIp,
        `rm -f ${shellEscape(logFile)} ${shellEscape(exitFile)}`, undefined, { op: 'migration.v2v' },
      ).catch(() => {})

      const elapsed = (Date.now() - startedAt) / 1000
      if (exitCode === 0) {
        await appendLog(jobId, `virt-v2v completed in ${elapsed.toFixed(0)}s`, "success")
        return { success: true, output }
      }
      // Non-zero exit: surface the tail of the log as the error message so
      // the caller can show something actionable without scrolling through
      // a 4000-char log.
      const errTail = output.trim().split("\n").slice(-20).join("\n")
      return {
        success: false,
        output,
        error: `virt-v2v exited ${exitCode} after ${elapsed.toFixed(0)}s. Last lines:\n${errTail}`,
      }
    }

    // Still running — emit a liveness log every 60 s so the user sees
    // activity during virt-v2v's silent phases (Inspecting / Converting can
    // run for 5-15 min with zero output while the tool streams data from
    // vCenter in the background). We also include the size of the output
    // dir as a secondary progress signal: even when no phase log is
    // emitted, virt-v2v writes to an overlay file in outputDir whose size
    // grows as data is downloaded. That way the user can tell the
    // migration is *actually* doing work vs hung. The space in use, not the
    // apparent size: a sparse raw output has its final length from the start,
    // and 1 % of a 5 TB disk outlasts the stall limit (discussion 1657).
    const duResult = await executeSSH(
      config.targetConnectionId,
      nodeIp,
      `du -s --block-size=1 ${shellEscape(outputDir)} 2>/dev/null | awk '{print $1}'`, undefined, { op: 'migration.v2v' },
    )
    const bytesRaw = (duResult.output || "").trim()
    const bytes = Number.parseInt(bytesRaw, 10)
    const sizeSuffix = (Number.isFinite(bytes) && bytes > 0)
      ? `, output dir now ${(bytes / 1073741824).toFixed(2)} GB`
      : ""

    // Stall detection: signature combines output-dir size with the tail of
    // the v2v log. If neither changes for stallTimeoutMs we treat v2v as
    // stuck (most common cause: the temp filesystem filled up and writes
    // are blocked). Reset signature timestamp on ANY change so legitimate
    // long silent phases followed by progress don't trigger false positives.
    const tailSig = (tailResult.output || "").trim().slice(-200)
    const activitySignature = `${bytesRaw}|${tailSig}`
    if (activitySignature !== lastActivitySignature) {
      lastActivitySignature = activitySignature
      lastActivitySignatureAt = Date.now()
    } else if (Date.now() - lastActivitySignatureAt > stallTimeoutMs) {
      await stopV2v()
      const stallMin = Math.round(stallTimeoutMs / 60000)
      // Surface a df snapshot so the user can tell whether /tmp is the culprit.
      const dfRes = await executeSSH(
        config.targetConnectionId,
        nodeIp,
        `df -h ${shellEscape(outputDir)} 2>/dev/null | tail -n 1`, undefined, { op: 'migration.v2v' },
      ).catch(() => ({ output: "" }))
      const dfLine = (dfRes.output || "").trim()
      return {
        success: false,
        output: "",
        error:
          `virt-v2v stalled: no output growth or log activity for ${stallMin} min${sizeSuffix}. ` +
          (dfLine ? `df: ${dfLine}. ` : "") +
          `Most common cause: the temp storage filesystem is full. Select a larger temp storage ` +
          `in the migration modal, or override the stall threshold via V2V_STALL_TIMEOUT_MS.`,
      }
    }

    if (Date.now() - loggedNoProgressAt > 60_000) {
      loggedNoProgressAt = Date.now()
      const elapsed = (Date.now() - startedAt) / 1000
      await appendLog(
        jobId,
        `virt-v2v still running (${elapsed.toFixed(0)}s elapsed${sizeSuffix}). ` +
        `Silent phases (Inspecting/Converting/Mapping) can take several minutes; ` +
        `progress updates resume during "Copying disk".`,
        "info",
      )
    }
  }
}

/** The way out of a guest without room for the conversion (discussion 1657). */
const LOW_GUEST_SPACE_ADVICE =
  "Free up a few GB there in the source VM, or extend that drive, shut the VM down cleanly, then migrate again. " +
  "The Proxmox storages and the temporary storage are not the cause"

/** Stop before anything is copied when VMware Tools reported a system drive virt-v2v will refuse. */
async function checkReportedSpace(jobId: string, disks: GuestDiskUsage[] | undefined) {
  const system = reportedSystemDrive(disks)
  if (system?.room === "low") {
    throw new Error(
      `Nothing was copied. ${describeReportedDrive(system)}. Free up a few GB there in the source VM, or extend that drive, leave the VM running a few minutes ` +
      "so that VMware Tools report it, shut it down cleanly, then migrate again. The Proxmox storages and the temporary storage are not the cause",
    )
  }
  if (system?.room === "unsure") await appendLog(jobId, describeReportedDrive(system), "warn")
}

/** The format of the converted images: qcow2 when written straight onto a file-based storage, raw otherwise. */
function v2vOutputFormat(directWriteDir: string | null | undefined): "qcow2" | "raw" {
  return directWriteDir ? "qcow2" : "raw"
}

function haveSeveralFormats(paths: string[]): boolean {
  return new Set(paths.map(diskFormatOf)).size > 1
}

/**
 * virt-v2v's input for disk files on the node. `-if` names one format for all
 * of them, so disks of several formats go through a domain XML instead, which
 * the caller writes to `libvirtXmlPath` beforehand.
 */
function localDisksInput(paths: string[], libvirtXmlPath: string | undefined): string {
  if (!haveSeveralFormats(paths)) return `-i disk -if ${diskFormatOf(paths[0])} ${paths.map(p => shellEscape(p)).join(" ")}`
  if (!libvirtXmlPath) throw new Error("Disks of several formats require a pre-written libvirt domain XML at libvirtXmlPath")

  return `-i libvirtxml ${shellEscape(libvirtXmlPath)}`
}

/**
 * Build the virt-v2v command string based on source type and config.
 */
function buildV2vCommand(
  jobId: string,
  config: V2vMigrationConfig,
  username: string,
  host: string,
  supportsBlockDriver: boolean,
  /**
   * If set, virt-v2v reads the listed VMDK files from the local FS instead of
   * connecting to the source hypervisor. Used by the NFC transport path: the
   * disks have already been downloaded by runVcenterNfcExport(), so virt-v2v
   * doesn't need network access to vCenter. For 1 disk we use `-i disk`, for
   * 2+ we use `-i libvirtxml` pointing at `libvirtXmlPath` (caller-written).
   */
  preDownloadedDiskPaths?: string[],
  /**
   * Path (on the target node) to a synthesized libvirt domain XML that
   * references every entry in preDownloadedDiskPaths as a <disk> element.
   * Required when preDownloadedDiskPaths has more than one entry.
   */
  libvirtXmlPath?: string,
  /**
   * Value for `--root`. Without it virt-v2v uses its default `--root ask`,
   * which PROMPTS on stdin for any guest whose inspection finds more than one
   * bootable root (dual-boot, but also every SLES/openSUSE guest using btrfs
   * snapper snapshots). We run virt-v2v detached, so a prompt is a hard failure
   * (`exception: End_of_file`, discussion #738). Passed by the caller either
   * from config.v2vRoot or from the automatic retry that reads the candidate
   * list out of the first attempt's log.
   */
  rootDevice?: string,
  /**
   * Convert straight into this directory instead of `<tempStorage>/v2v-<jobId>`
   * (#292). Set by the pipeline to a staging directory ON the file-based target
   * storage, so the converted image is born on the storage's own filesystem and
   * Phase 6 can adopt it by rename instead of paying a second full-disk copy
   * with `qm disk import`. Also switches the output to qcow2 (`-of qcow2`), the
   * format that storage wants — producing it here is what used to be `qm disk
   * import --format qcow2`'s job. Without the override the output is raw: the
   * block-storage path feeds that image to `qemu-img convert -n -f raw`.
   */
  outputDirOverride?: string,
): string {
  // Request data that reaches node-side commands: only a plain absolute path passes.
  const tempBase = assertAbsPath(config.tempStorage || '/tmp')
  const outputDir = outputDirOverride || `${tempBase}/v2v-${jobId}`
  const pwFile = `${tempBase}/v2v-pwfile-${jobId}`
  const vmNameEsc = shellEscape(config.sourceVmName)

  let v2vCmd: string
  // --block-driver landed in libguestfs/virt-v2v but is not present in every
  // 2.x build (Debian 12 Bookworm's 2.0.x, plus some 2.2.0 packages that predate
  // the flag). Without it virt-v2v defaults to virtio-blk driver injection for
  // Windows. Linux guests boot fine either way; Windows guests in the fallback
  // path are attached on virtio0 instead of scsi0 (see `useVirtioBlk` at the
  // disk-attach loop) so the injected viostor.sys matches the actual bus.
  const blockDriverOpt = supportsBlockDriver ? '--block-driver virtio-scsi ' : ''
  // NOTE: no trailing `2>&1`. The caller (runVirtV2vWithProgress) wraps the
  // whole command in a nohup + file redirect (`> log 2>&1`) so the streams
  // are merged into a log file, then polled for progress. Putting a `2>&1`
  // here would be redundant (and actively wrong if the caller wraps us).
  // --root pins the filesystem to convert so virt-v2v never falls back to its
  // interactive default (`--root ask`). Sanitized here as well as at the call
  // site: this string goes straight onto an SSH command line.
  const safeRoot = sanitizeV2vRoot(rootDevice)
  const rootOpt = safeRoot ? `--root ${shellEscape(safeRoot)} ` : ''
  // -of qcow2 ONLY in direct-write mode: the file-based storage wants qcow2 and
  // producing it here is what makes the qm-disk-import copy skippable (#292).
  // Raw otherwise, by name: without -of the output takes the format of the
  // input, and every later step opens the file in the format asked for here.
  const outputFormatOpt = `-of ${v2vOutputFormat(outputDirOverride)} `
  const v2vOpts = `${rootOpt}${blockDriverOpt}${outputFormatOpt}-o local -os ${shellEscape(outputDir)} --machine-readable`

  // Pre-downloaded local disks (NFC export path for vSAN). This bypasses the
  // sourceType-specific URI building below since virt-v2v doesn't need to talk
  // to the hypervisor anymore.
  if (preDownloadedDiskPaths && preDownloadedDiskPaths.length > 0) {
    if (preDownloadedDiskPaths.length === 1) {
      // Single-disk fast path: virt-v2v -i disk works directly on one VMDK
      // without any extra metadata file. Simpler and battle-tested.
      const diskArg = shellEscape(preDownloadedDiskPaths[0])
      const cmd = `virt-v2v -i disk -if ${diskFormatOf(preDownloadedDiskPaths[0])} ${diskArg} ${v2vOpts}`
      // Caller (runVirtV2vWithProgress) ensures outputDir exists before launching.
    return cmd
    }
    // Multi-disk path: virt-v2v's -i disk only takes one disk, so we use
    // -i libvirtxml with a synthesized domain XML referencing every downloaded
    // VMDK. The caller (runV2vMigrationPipeline) is responsible for writing the
    // XML file to `libvirtXmlPath` on the target node BEFORE this command runs.
    // We don't build the XML here because that needs SOAP-side metadata
    // (memory, vcpu count, firmware) which isn't available in this synchronous
    // command builder.
    if (!libvirtXmlPath) {
      throw new Error(
        `Multi-disk NFC path requires a pre-written libvirt domain XML at ` +
        `libvirtXmlPath; the caller did not provide one. This is a pipeline bug, ` +
        `not a user-facing error.`,
      )
    }
    const cmd = `virt-v2v -i libvirtxml ${shellEscape(libvirtXmlPath)} ${v2vOpts}`
    // Caller (runVirtV2vWithProgress) ensures outputDir exists before launching.
    return cmd
  }

  switch (config.sourceType) {
    case "vcenter": {
      // libvirt vpx URI formats:
      //   Standalone host: vpx://USER@VCENTER/DATACENTER/host/ESX-HOST?no_verify=1
      //   Clustered host:  vpx://USER@VCENTER/DATACENTER/host/CLUSTER/ESX-HOST?no_verify=1
      // Components must be percent-encoded (not shell-escaped) because the URI is a
      // single token; the surrounding shellEscape on the whole URI handles shell quoting.
      // The '@' in SSO usernames like "administrator@vsphere.local" is a URI-reserved
      // separator and MUST be encoded as %40, otherwise libvirt's parse_uri rejects it.
      if (!config.vcenterDatacenter || !config.vcenterHost) {
        // Diagnostic: which one(s) are missing so the user can tell whether SOAP
        // discovery silently failed (both empty), or only one field arrived (likely
        // a stale frontend cache that sent the legacy payload before re-listing VMs).
        const missing: string[] = []
        if (!config.vcenterDatacenter) missing.push("vcenterDatacenter")
        if (!config.vcenterHost) missing.push("vcenterHost")
        throw new Error(
          `vCenter migration is missing required field(s): ${missing.join(", ")}. ` +
          `These are normally auto-discovered server-side by listing the VMs on the ` +
          `vCenter connection (SOAP -> soapResolveHostInventoryPaths). If this error ` +
          `persists, refresh the VM list in the UI (the cached inventory may pre-date ` +
          `the discovery feature) and check the server logs for "[vmware/vms] Resolved ` +
          `only N/M ESXi host inventory paths" warnings.`,
        )
      }
      const userEnc = encodeURIComponent(username)
      const hostEnc = encodeURIComponent(host)
      const dcEnc = encodeURIComponent(config.vcenterDatacenter)
      const esxiEnc = encodeURIComponent(config.vcenterHost)
      // Cluster segment is optional. When the ESXi host is part of a vSphere cluster
      // (vSAN, DRS, HA, etc.) libvirt requires the cluster name in the inventory path;
      // omitting it would cause "Could not find domain at host" from the vpx driver.
      const clusterSegment = config.vcenterCluster
        ? `${encodeURIComponent(config.vcenterCluster)}/`
        : ""
      const uri = `vpx://${userEnc}@${hostEnc}/${dcEnc}/host/${clusterSegment}${esxiEnc}?no_verify=1`
      v2vCmd = `virt-v2v -ic ${shellEscape(uri)} -ip ${shellEscape(pwFile)} ${v2vOpts} -- ${vmNameEsc}`
      break
    }
    case "hyperv": {
      if (config.diskPaths && config.diskPaths.length > 0) {
        // Disk-based mode: no credentials needed
        v2vCmd = `virt-v2v ${localDisksInput(config.diskPaths, libvirtXmlPath)} ${v2vOpts}`
      } else {
        // Network mode: connect to Hyper-V host. Same percent-encode rule as vpx above.
        const userEnc = encodeURIComponent(username)
        const hostEnc = encodeURIComponent(host)
        const uri = `hyperv://${userEnc}@${hostEnc}`
        v2vCmd = `virt-v2v -ic ${shellEscape(uri)} -ip ${shellEscape(pwFile)} ${v2vOpts} -- ${vmNameEsc}`
      }
      break
    }
    case "nutanix": {
      if (!config.diskPaths || config.diskPaths.length === 0) {
        throw new Error("Nutanix migrations require diskPaths to be specified")
      }
      v2vCmd = `virt-v2v ${localDisksInput(config.diskPaths, libvirtXmlPath)} ${v2vOpts}`
      break
    }
    case "esxi-direct": {
      // Direct ESXi migration without vCenter. virt-v2v reads the .vmx over SSH and
      // pulls each referenced VMDK through the same channel. Requires SSH enabled
      // with a private key on the source ESXi connection (password auth is not
      // supported by virt-v2v's -it ssh module). The caller (credentials prep above)
      // writes the key + a permissive ssh_config under a per-job HOME directory so
      // ssh picks up the correct identity without mutating /root/.ssh.
      if (!config.vmxPath || !config.esxiHost) {
        throw new Error("esxi-direct source requires vmxPath and esxiHost in the config")
      }
      const userEnc = encodeURIComponent(username)
      const hostEnc = encodeURIComponent(config.esxiHost)
      // Encode each path segment (datastore names can contain spaces/parens like
      // "Datastore (1)"). Leading slashes preserved so URL stays absolute.
      const vmxEncoded = config.vmxPath.split('/').map(s => s ? encodeURIComponent(s) : s).join('/')
      const sshUrl = `ssh://${userEnc}@${hostEnc}${vmxEncoded}`
      const homeDir = `${tempBase}/v2v-home-${jobId}`
      const agentSock = `${tempBase}/v2v-agent-${jobId}.sock`
      // Prefix with `env HOME=... SSH_AUTH_SOCK=...` rather than bare assignments
      // because the outer wrapper (runVirtV2vWithProgress) prepends `stdbuf -oL`
      // to the command — and `stdbuf HOME=...` would try to exec the literal
      // string "HOME=..." as a program. `env` handles the assignments and exec's
      // virt-v2v. HOME is for the vmx read step (system ssh); SSH_AUTH_SOCK is
      // for nbdkit-ssh/libssh which ignores $HOME and would otherwise look for
      // identity files under /root/.ssh.
      v2vCmd = `env HOME=${shellEscape(homeDir)} SSH_AUTH_SOCK=${shellEscape(agentSock)} virt-v2v -v -x -i vmx -it ssh ${shellEscape(sshUrl)} ${v2vOpts}`
      break
    }
    default:
      throw new Error(`Unsupported source type: ${config.sourceType}`)
  }

  // Caller (runVirtV2vWithProgress) ensures outputDir exists before launching.
  return v2vCmd
}

/**
 * Parse virt-v2v output lines and update job progress.
 */
async function processV2vOutput(jobId: string, output: string, progressOffset: number = 0, progressScale: number = 100): Promise<void> {
  const lines = output.split("\n")
  let maxProgress = -1
  let lastStep = ""
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue

    const progress = parseV2vLine(trimmed)
    if (!progress) continue

    // Track the latest phase name and the max progress seen in this batch.
    // virt-v2v repeats the same phase message multiple times (esp. around
    // disk transitions) and legacy percent lines reset to 0 at the start of
    // each disk — we don't want the UI progress bar to bounce backwards.
    if (progress.step) lastStep = progress.step
    if (progress.percent > 0) {
      const v2vPct = calculateOverallProgress(progress)
      if (v2vPct > maxProgress) maxProgress = v2vPct
    }
  }
  // Single updateJob call per batch (instead of one per line) to avoid
  // hammering the DB during the polling loop which runs every 5s.
  const patch: Record<string, any> = {}
  if (maxProgress >= 0) {
    const globalPct = Math.round(progressOffset + (maxProgress / 100) * progressScale)
    patch.progress = Math.min(globalPct, 100)
  }
  if (lastStep) {
    // currentStep is surfaced in the UI under each migration job card.
    // Showing "Copying disk 1/2" / "Inspecting the source" etc. is more
    // informative than the raw pipeline state names (transferring,
    // creating_vm) while virt-v2v runs.
    patch.currentStep = lastStep
  }
  if (Object.keys(patch).length > 0) {
    await updateJob(jobId, "transferring", patch)
  }
}

/** Prism Central client built from the stored source connection credentials. */
async function nutanixClientForConnection(prisma: ReturnType<typeof getTenantPrisma>, sourceConnectionId: string) {
  const sourceConn = await prisma.connection.findUnique({
    where: { id: sourceConnectionId },
    select: { baseUrl: true, apiTokenEnc: true, insecureTLS: true },
  })
  if (!sourceConn?.apiTokenEnc) {
    throw new Error("Nutanix source connection credentials not found")
  }

  const creds = decryptSecret(sourceConn.apiTokenEnc)
  const colonIdx = creds.indexOf(":")
  const ntxUser = colonIdx > 0 ? creds.substring(0, colonIdx) : "admin"
  const ntxPass = colonIdx > 0 ? creds.substring(colonIdx + 1) : creds

  const { NutanixClient } = await import("@/lib/nutanix/client")
  const ntxClient = new NutanixClient({
    baseUrl: sourceConn.baseUrl,
    username: ntxUser,
    password: ntxPass,
    insecureTLS: sourceConn.insecureTLS,
  })

  return { ntxClient, insecureTLS: sourceConn.insecureTLS }
}

/**
 * The node tools virt-v2v needs: virt-v2v itself (refused when missing), the
 * ntfs-3g plugin for Compact OS guests (installed when missing) and the
 * `--block-driver` probe. Returns whether `--block-driver` is supported.
 */
async function checkV2vTools(jobId: string, config: V2vMigrationConfig, nodeIp: SshTarget): Promise<boolean> {
  // Verify virt-v2v is installed
  const v2vCheck = await executeSSH(config.targetConnectionId, nodeIp, "which virt-v2v", undefined, { op: 'migration.v2v' })
  if (!v2vCheck.success || !v2vCheck.output?.trim()) {
    throw new Error("virt-v2v is not installed on the target node. Install it with: apt-get install virt-v2v")
  }
  await appendLog(jobId, "virt-v2v is available on target node", "success")

  // Windows guests installed with "Compact OS" store their system files as
  // WOF reparse points; libguestfs only sees them through the ntfs-3g
  // system-compression plugin, which Debian does not ship. Nodes prepared
  // before this check existed lack it, so make sure of it here rather than
  // fail half an hour later with "No root device found".
  const ntfsPluginCheck = await executeSSH(config.targetConnectionId, nodeIp, ntfsCompressionPluginCheckCommand(), undefined, { op: 'migration.v2v' })
  if (!ntfsPluginCheck.output?.trim().endsWith("yes")) {
    await appendLog(jobId, "Installing the ntfs-3g system-compression plugin for libguestfs (Compact OS Windows guests)...")
    const pluginInstall = await executeSSH(
      config.targetConnectionId,
      nodeIp,
      `bash -c ${shellEscape(downloadProxyPrefix(await readNodeDownloadProxy(config.targetConnectionId)) + ntfsCompressionPluginInstallScript())}`,
      10 * 60 * 1000, { op: 'migration.v2v' },
    )
    if (pluginInstall.success) {
      await appendLog(jobId, "ntfs-3g system-compression plugin installed", "success")
    } else {
      await appendLog(
        jobId,
        `Could not install the ntfs-3g system-compression plugin (${(pluginInstall.error || pluginInstall.output || "unknown error").trim().slice(0, 300)}). ` +
        `A Windows guest using Compact OS will not be recognised; run 'compact /compactos:never' in the guest or install the plugin manually.`,
        "warn",
      )
    }
  }

  // Probe virt-v2v capability for --block-driver (introduced in 2.2.0).
  // Debian 12 Bookworm (PVE 8 base) ships virt-v2v 2.0.x which lacks this flag.
  const blockDriverProbe = await executeSSH(
    config.targetConnectionId,
    nodeIp,
    "virt-v2v --help 2>&1 | grep -q -- '--block-driver' && echo yes || echo no", undefined, { op: 'migration.v2v' },
  )
  const supportsBlockDriver = blockDriverProbe.output?.trim() === "yes"
  if (!supportsBlockDriver) {
    await appendLog(
      jobId,
      "virt-v2v on this node does not support --block-driver. Falling back to virtio-blk: Windows data disks will be attached on virtio0 (matching the injected viostor.sys driver) instead of scsi0.",
      "warn",
    )
  }
  return supportsBlockDriver
}

/**
 * Main virt-v2v migration pipeline
 */
export async function runV2vMigrationPipeline(
  jobId: string,
  config: V2vMigrationConfig,
  tenantId: string
): Promise<void> {
  // Register tenant-scoped prisma for this job
  const prisma = getTenantPrisma(tenantId)
  jobPrisma.set(jobId, prisma)
  // Cancel and the multi-boot root pick both arrive from route handlers that
  // may hold their own copy of this module, so the row is what this run reads
  // them from (lib/migration/operator-signals).
  await startOperatorSignalWatch(prisma, jobId, signals => {
    if (signals.cancelled) cancelledJobs.add(jobId)
    if (signals.rootChoice) requestV2vRootChoice(jobId, signals.rootChoice)
  })

  let targetVmid: number | null = null
  /**
   * True only once PVE has actually accepted the create call. `targetVmid` is
   * set much earlier (Phase 3 reserves an id via /cluster/nextid, or takes the
   * user's), while the VM itself is created after the conversion in Phase 5, so
   * a failure in between left the cleanup path trying to destroy a VM that was
   * never created: PVE answered 500 "Configuration file ... does not exist" and
   * we told the user to run `qm destroy` on a VMID that holds nothing (#738).
   */
  let vmCreated = false
  // Request data that reaches node-side commands: only a plain absolute path passes.
  const tempBase = assertAbsPath(config.tempStorage || '/tmp')
  /**
   * Working directory on the temp storage: the NFC source downloads and the
   * synthesized libvirt XML always live here, whatever the target storage is.
   * Keyed on jobId, never on the VMID: the create loop in Phase 5 can pick a
   * different id on collision (#292).
   */
  const tempDir = `${tempBase}/v2v-${jobId}`
  /**
   * Where virt-v2v writes the CONVERTED disks. Defaults to the temp directory;
   * Phase 1 repoints it to a staging directory on the target storage when that
   * storage is file-based (#292), so the converted image is born on the
   * storage's own filesystem and Phase 6 adopts it by rename instead of paying
   * a second full-disk copy through `qm disk import`. Staged OUTSIDE the
   * storage's images/ tree on purpose: PVE scans images/ for volumes, and a
   * failed conversion must not leave stray files there.
   */
  let outputDir = tempDir
  /** Non-null exactly when the direct-write staging above is active (#292). */
  let directWriteDir: string | null = null
  const pwFile = `${tempBase}/v2v-pwfile-${jobId}`
  let nutanixImageUuids: string[] = []  // Track Nutanix images for cleanup
  const hypervMount = hypervJobMountRoot(jobId)
  let hypervMounted = false  // Track CIFS mount for cleanup
  // When the esxi-direct path bootstrapped a one-shot SSH key onto the source
  // ESXi host (because the connection was configured with password auth only),
  // we record the pubkey + ESXi auth details so cleanup can sed it out of the
  // remote authorized_keys files and not leave the key persisted after the job.
  let esxiTempKeyBootstrap: { pubKey: string; esxiHost: string; esxiUser: string; esxiPort: number; esxiPass: string; knownHostsFile: string } | null = null
  // When we had to seed /root/.ssh/known_hosts for libssh (used by nbdkit-ssh, which
  // ignores $HOME and reads the system user's homedir via getpwuid), record the host
  // so cleanup removes our entry via ssh-keygen -R and doesn't leave trust pinned.
  let esxiKnownHostsSeeded: { esxiHost: string; esxiPort: number } | null = null
  // Per-job ssh-agent spawned to hold the job's private key so nbdkit-ssh/libssh can
  // authenticate without relying on /root/.ssh/id_* (which we don't want to clobber).
  // We record the sock + pid paths for cleanup; virt-v2v gets SSH_AUTH_SOCK via env.
  let esxiSshAgent: { sockPath: string; pidPath: string } | null = null

  // Undo what the esxi-direct preparation left on the node and the ESXi host:
  // the one-shot key in ESXi's authorized_keys, the per-job HOME (private key,
  // ssh config, known_hosts), the ssh-agent and the host key lines libssh read.
  // Runs at the end of a successful run and on failure; each part runs once.
  // Returns what could not be cleaned.
  async function cleanupEsxiDirectAccess(nodeIp: Parameters<typeof executeSSH>[1], timeoutMs: number): Promise<string[]> {
    const failed: string[] = []
    // If we bootstrapped a one-shot ESXi key (password-auth source), remove the
    // corresponding line from ESXi's authorized_keys before we nuke the home dir —
    // otherwise the key stays accepted on ESXi forever. We try both default
    // locations since the deploy step also tried both.
    if (esxiTempKeyBootstrap) {
      const bootstrap = esxiTempKeyBootstrap
      esxiTempKeyBootstrap = null
      const { pubKey, esxiHost: ehost, esxiUser: euser, esxiPort: eport, esxiPass, knownHostsFile } = bootstrap
      // sed pattern: match on the first 40 chars of the base64 body, which is unique
      // enough to not collide with other keys but short enough to escape safely.
      const pubFingerprint = pubKey.split(/\s+/)[1]?.substring(0, 40) || ""
      if (pubFingerprint) {
        const esxiSshOpts = `${esxiStrictSshOptions(knownHostsFile)} -o LogLevel=ERROR -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PreferredAuthentications=keyboard-interactive,password`
        const revokeCmd = sshpassEsxiCommand(esxiSshOpts, eport, euser, ehost, authorizedKeysRevokeCommand(euser, pubFingerprint, "REVOKED"))
        const revokeResult = await executeSSH(config.targetConnectionId, nodeIp, revokeCmd, timeoutMs, { op: 'migration.v2v', stdin: esxiPasswordStdin(esxiPass) })
        if (!revokeResult.output?.includes("REVOKED")) {
          failed.push(`esxi-authorized-keys revoke: ${revokeResult.error || revokeResult.output?.substring(0, 150) || "unknown"}`)
        }
      }
    }
    // esxi-direct staged its SSH key under a per-job HOME; remove it whether we
    // took that branch or not — rm -rf on a non-existent path succeeds silently.
    const esxiHomeDir = `${tempBase}/v2v-home-${jobId}`
    const rmHome = await executeSSH(config.targetConnectionId, nodeIp, `rm -rf ${shellEscape(esxiHomeDir)}`, timeoutMs, { op: 'migration.v2v' })
    if (!rmHome.success) failed.push(`${esxiHomeDir}: ${rmHome.error || "unknown"}`)
    // Kill the per-job ssh-agent and remove its socket/pidfile. Each step is a
    // single-prefix executeSSH call (cat ', kill , rm -f 'v2v-agent-...') so it
    // matches the orchestrator SSH allowlist without needing a shell wrapper.
    if (esxiSshAgent) {
      const agent = esxiSshAgent
      esxiSshAgent = null
      const readPid = await executeSSH(config.targetConnectionId, nodeIp, `cat ${shellEscape(agent.pidPath)}`, timeoutMs, { op: 'migration.v2v' })
      const rawPid = readPid.output?.trim() || ""
      if (/^\d+$/.test(rawPid)) {
        const killRes = await executeSSH(config.targetConnectionId, nodeIp, `kill ${rawPid}`, timeoutMs, { op: 'migration.v2v' })
        if (!killRes.success) failed.push(`kill ssh-agent ${rawPid}: ${killRes.error || killRes.output?.substring(0, 150) || "unknown"}`)
      }
      const rmSock = await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(agent.sockPath)} ${shellEscape(agent.pidPath)}`, timeoutMs, { op: 'migration.v2v' })
      if (!rmSock.success) failed.push(`ssh-agent files: ${rmSock.error || rmSock.output?.substring(0, 150) || "unknown"}`)
    }
    // If we seeded /root/.ssh/known_hosts for libssh, strip the entries we added,
    // one single-prefix ssh-keygen -R call per name (the allowlist prefers them
    // over `;`-chained ones).
    if (esxiKnownHostsSeeded) {
      const seeded = esxiKnownHostsSeeded
      esxiKnownHostsSeeded = null
      for (const name of knownHostsNames(seeded.esxiHost, seeded.esxiPort)) {
        await executeSSH(config.targetConnectionId, nodeIp,
          `ssh-keygen -R ${shellEscape(name)} -f /root/.ssh/known_hosts`, timeoutMs, { op: 'migration.v2v' }).catch(() => {})
      }
    }

    return failed
  }
  // NFC transport state (used when source = vCenter and any disk is on vSAN).
  // We open a long-lived SOAP session for the duration of the NFC export and
  // logout in cleanup; the downloaded disks must also be removed in both
  // success and failure paths so we don't leak temp space on the PVE node.
  let vmwareSession: SoapSession | null = null
  let nfcDownloadedDisks: string[] = []
  // When NFC export ran, virt-v2v's -i disk mode loses the source VM metadata
  // (CPU, RAM, NIC model/MAC) because those live in the VMX/OVF, not in the disk.
  // We capture the parsed source config at vSAN detection time and use it later
  // in Phase 5 to override the sparse defaults virt-v2v would otherwise emit.
  let sourceVmwareConfig: EsxiVmConfig | null = null
  let nutanixDiskBytes = 0
  // Same gap for the other -i disk sources: the Hyper-V host (WinRM) or Prism
  // Central knows the real CPU count, memory and NICs with their MACs, where
  // virt-v2v writes 1 vCPU / 2 GB and a single NIC with no MAC.
  let sourceSizing: SourceSizing | null = null
  // Live migration state. When migrationType=="live" and the source VM is
  // powered on, we snapshot before the NFC export so transfer happens while
  // the VM keeps serving traffic, then power off + remove the snapshot right
  // before virt-v2v conversion. The MOR is tracked so the catch/finally blocks
  // can remove the snapshot even on failure paths.
  let liveSnapshotMor: string | null = null
  let livePoweredOff = false

  // Liveness signal for the orphan sweep (#608): bump updatedAt while the job
  // runs so a long silent step (#606) is never mistaken for a dead process.
  const stopHeartbeat = startJobHeartbeat({ jobId, prisma })

  try {
    // Guest conversion (#1575): only the vCenter path can import without it;
    // every other source keeps virt-v2v, whatever the config says.
    const convertGuest = !(config.convertGuest === false && config.sourceType === "vcenter")

    // The request may name disk files, which the node opens as root: those of
    // the Hyper-V share only. The disks of the other sources are never named by it.
    if (config.sourceType !== "hyperv") config.diskPaths = undefined
    else if (config.diskPaths) assertHypervDiskPaths(config.diskPaths)

    // ── PHASE 1: Preflight ──
    await updateJob(jobId, "preflight")
    await appendLog(jobId, "Starting virt-v2v pre-flight checks...")

    // Get PVE connection
    const pveConn = await getConnectionById(config.targetConnectionId)
    const nodeIp = await resolveNodeSshEndpoint(pveConn, config.targetNode)
    await appendLog(jobId, `Target node: ${config.targetNode} (${formatSshEndpoint(nodeIp)})`)

    // The first command on the node, as in the other pipelines: an account
    // without the migrations sudo profile is told so here, not later as a
    // missing tool.
    const sshTest = await executeSSH(config.targetConnectionId, nodeIp, "echo ok", undefined, { op: 'migration.v2v' })
    if (!sshTest.success) throw new Error(`SSH to Proxmox node failed: ${sshTest.error}`)

    // Guest conversion off (#1575, vCenter only): virt-v2v never runs, so the
    // node does not need it, and Phase 6 keeps the boot disk of a Windows
    // guest on SATA (supportsBlockDriver only matters to converted guests).
    const supportsBlockDriver = convertGuest
      ? await checkV2vTools(jobId, config, nodeIp)
      : true
    if (!convertGuest) {
      await appendLog(jobId, "Guest conversion is off: the disks are imported as they are, virt-v2v is not used", "info")
    }

    // Resolve the target storage ONCE, before the conversion (#292). Phase 6
    // used to fetch it only after virt-v2v had written the converted image to
    // the temp directory — too late to decide WHERE the conversion writes. The
    // path MUST come from the storage config: a dir storage points at an
    // arbitrary path (/mnt/pve/<storage> is NOT a valid assumption), and
    // /var/lib/vz only covers the API omitting the field on stock "local".
    const storageConfig = await pveFetch<any>(
      pveConn,
      `/storage/${encodeURIComponent(config.targetStorage)}`
    )
    const storageType = storageConfig?.type || "dir"
    const isFileBased = isFileBasedStorage(storageType)
    const storagePath: string = storageConfig?.path || '/var/lib/vz'
    if (isFileBased && storagePath) {
      // Guard against a dead mount (#292): converting "onto the storage" while
      // its NFS/CIFS mount is down would silently fill the root filesystem
      // under the mountpoint and hide the files once the mount returns. The
      // legacy flow failed loudly at `qm disk import` in that state, so
      // anything but a positively active storage keeps the legacy temp path
      // (correct, just twice the I/O).
      const storageStatus = await pveFetch<any>(
        pveConn,
        `/nodes/${encodeURIComponent(config.targetNode)}/storage/${encodeURIComponent(config.targetStorage)}/status`,
      ).catch(() => null)
      const storageActive = storageStatus?.active === 1 || storageStatus?.active === true
      if (storageActive) {
        directWriteDir = `${storagePath}/proxcenter-v2v/${jobId}`
        outputDir = directWriteDir
        await appendLog(
          jobId,
          `Target storage "${config.targetStorage}" (${storageType}) is file-based: ` +
          `${convertGuest ? "virt-v2v will convert" : "the disks are written"} straight into ${directWriteDir}, so the disks can be ` +
          `adopted in place instead of paying a second full copy through qm disk import.`,
          "info",
        )
      } else {
        await appendLog(
          jobId,
          `Target storage "${config.targetStorage}" is file-based but not reported active on ${config.targetNode}; ` +
          `keeping the conversion on the temp storage (qm disk import will copy the disks).`,
          "warn",
        )
      }
    }

    // Per-disk target storage and exclusion (#317, lot 2). virt-v2v writes every
    // converted disk into `-o local -os <outputDir>` and cannot leave one out, so
    // the per-disk choices apply in the Phase 6 import loop: output file i is
    // source disk i and goes onto the storage chosen for that disk; an excluded
    // disk is converted but never imported (its file goes with the output dir).
    // The staging decision above stays on the default storage. Every other
    // storage the choices name is resolved here, once, as soon as the source
    // disk list is known, so an unknown or inactive storage fails the job
    // before the long conversion instead of after it.
    const targetStorages = new Map<string, TargetStorageInfo>([
      [config.targetStorage, { type: storageType, isFileBased, path: storagePath }],
    ])
    const storageInfo = async (storage: string): Promise<TargetStorageInfo> => {
      const known = targetStorages.get(storage)
      if (known) return known
      let extra: any
      try {
        extra = await pveFetch<any>(pveConn, `/storage/${encodeURIComponent(storage)}`)
      } catch (err: any) {
        throw new Error(`Target storage "${storage}" chosen for a disk in the migration options is not known to the cluster: ${err?.message || String(err)}`)
      }
      const extraStatus = await pveFetch<any>(
        pveConn,
        `/nodes/${encodeURIComponent(config.targetNode)}/storage/${encodeURIComponent(storage)}/status`,
      ).catch(() => null)
      if (!(extraStatus?.active === 1 || extraStatus?.active === true)) {
        throw new Error(`Target storage "${storage}" chosen for a disk in the migration options is not active on ${config.targetNode}`)
      }
      const extraType: string = extra?.type || "dir"
      const info: TargetStorageInfo = { type: extraType, isFileBased: isFileBasedStorage(extraType), path: extra?.path || "/var/lib/vz" }
      targetStorages.set(storage, info)
      return info
    }
    const hasDiskMappings = (config.disks?.length ?? 0) > 0
    // The source disks in source order, the list the per-disk choices index.
    // Known on the vCenter path (SOAP inspection) and read from the ESXi host
    // on the esxi-direct path when choices were made; null otherwise, as before.
    let sourceDisks: EsxiDiskInfo[] | null = null
    const applyDiskPlan = async (disks: EsxiDiskInfo[]) => {
      if (!hasDiskMappings) return
      const diskPlan = planDiskTargets(disks, config.disks, config.targetStorage)
      const planLine = describeDiskPlan(diskPlan, config.targetStorage)
      if (planLine) await appendLog(jobId, planLine)
      for (const storage of planStorages(diskPlan)) await storageInfo(storage)
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 1.5: Auto-mount Hyper-V SMB share ──
    if (config.sourceType === "hyperv") {
      const sourceConn = await prisma.connection.findUnique({
        where: { id: config.sourceConnectionId },
        select: { baseUrl: true, apiTokenEnc: true, hypervShareName: true, insecureTLS: true },
      })
      if (sourceConn?.apiTokenEnc) {
        const creds = decryptSecret(sourceConn.apiTokenEnc)
        const colonIdx = creds.indexOf(":")
        const smbUser = colonIdx > 0 ? creds.substring(0, colonIdx) : "Administrator"
        const smbPass = colonIdx > 0 ? creds.substring(colonIdx + 1) : creds
        const smbHost = (sourceConn.baseUrl || "").replace(/^https?:\/\//, "").replace(/:\d+\/?$/, "").split("/")[0]
        const shareName = (sourceConn as any).hypervShareName || "VMs"
        // Disks attached to the VM as the host reports them, mapped as in
        // the dialog. null when WinRM could not be read.
        let attachedDisks: string[] | null = null

        // The offline path copies the disk files as they are: the VM must be
        // powered off and carry no checkpoint (the active disk would be a
        // differencing .avhdx whose parent chain only resolves on Windows).
        // Without this gate virt-v2v inspects for half a minute and ends on
        // "No root device found", which says nothing about the actual cause.
        await appendLog(jobId, "Checking source VM state on the Hyper-V host...")
        try {
          const hyperv = new HyperVClient({
            host: smbHost,
            username: smbUser,
            password: smbPass,
            useSSL: sourceConn.insecureTLS ? false : (sourceConn.baseUrl || "").startsWith("https"),
          })
          const readiness = await hyperv.getVmReadiness(config.sourceVmId)
          if (readiness.state !== "Off") {
            throw new Error(
              `Hyper-V VM "${config.sourceVmName || config.sourceVmId}" is ${readiness.state}. ` +
              `Offline migration copies the virtual disk files, so the VM must be powered off first (Stop-VM).`,
            )
          }
          if (readiness.checkpointCount > 0) {
            throw new Error(
              `Hyper-V VM "${config.sourceVmName || config.sourceVmId}" has ${readiness.checkpointCount} checkpoint(s). ` +
              `Delete them (Remove-VMSnapshot merges the .avhdx chain into the base disk) before migrating.`,
            )
          }
          await appendLog(jobId, "Source VM is powered off with no checkpoint", "success")
          try {
            const sourceVm = await hyperv.getVM(config.sourceVmId, { shareName })
            sourceSizing = hypervSourceSizing(sourceVm)
            attachedDisks = sourceVm.diskMountPaths
          } catch (sizingErr: any) {
            await appendLog(jobId, `Could not read the source VM sizing and disks over WinRM: ${sizingErr?.message || String(sizingErr)}`, "warn")
          }
        } catch (probeErr: any) {
          const msg = probeErr?.message || String(probeErr)
          // Our own verdicts above are final; a failed probe (WinRM down) only warns,
          // the disk copy may still succeed and virt-v2v reports the rest.
          if (msg.startsWith("Hyper-V VM ")) throw probeErr
          await appendLog(jobId, `Could not verify the source VM state over WinRM: ${msg}`, "warn")
        }

        await appendLog(jobId, `Mounting Hyper-V SMB share //${smbHost}/${shareName}...`)

        // Ensure cifs-utils is installed
        const cifsCheck = await executeSSH(config.targetConnectionId, nodeIp, "which mount.cifs", undefined, { op: 'migration.v2v' })
        if (!cifsCheck.success || !cifsCheck.output?.trim()) {
          await appendLog(jobId, "Installing cifs-utils...")
          await executeSSH(config.targetConnectionId, nodeIp, "apt-get update -qq || true; apt-get install -y cifs-utils", undefined, { op: 'migration.v2v' })
        }

        // Mount the share, for this job only
        const mountCmd = `mkdir -p ${hypervMount} && mount -t cifs //${shellEscape(smbHost)}/${shellEscape(shareName)} ${hypervMount} -o username=${shellEscape(smbUser)},password=${shellEscape(smbPass)},file_mode=0777,dir_mode=0777`
          // The host serves the links, the kernel of the node follows them among
          // its own files. Best effort: an older node lacks nosymfollow, and each
          // path is resolved below anyway.
          + ` && { mount -o remount,bind,nosuid,nodev,noexec,nosymfollow ${hypervMount} 2>/dev/null || true; }`
        const mountResult = await executeSSH(config.targetConnectionId, nodeIp, mountCmd, undefined, { op: 'migration.v2v' })
        if (!mountResult.success) {
          throw new Error(`Failed to mount Hyper-V share: ${mountResult.error || mountResult.output}`)
        }
        hypervMounted = true
        await appendLog(jobId, "Hyper-V SMB share mounted", "success")

        // Without paths from the dialog (bulk migration, or a host that
        // reported none) the job takes the disks attached to the VM, read over
        // WinRM above. Never a scan of the share by file name: a disk need not
        // carry the VM name, and one that does may belong to another VM (#1255).
        let requestedDisks = config.diskPaths ?? []
        if (requestedDisks.length === 0) {
          if (attachedDisks === null) {
            throw new Error("Could not read the disks attached to this VM from the Hyper-V host over WinRM, so they cannot be located on the share. Check the Hyper-V connection, or migrate the VM on its own and enter its VHDX paths.")
          }
          if (attachedDisks.length === 0) {
            throw new Error(`Hyper-V VM "${config.sourceVmName || config.sourceVmId}" has no virtual hard disk attached.`)
          }
          await appendLog(jobId, `Disks attached to the VM on the Hyper-V host: ${attachedDisks.join(", ")}`)
          requestedDisks = attachedDisks
        }

        // Locate the disk files on the mounted share. The paths derive from
        // the host's; a share rooted elsewhere, or a job created before
        // relative paths were mapped, still resolves by file name as long as
        // it is unambiguous.
        const resolution = await resolveHypervDiskPaths(
          requestedDisks,
          (cmd) => executeSSH(config.targetConnectionId, nodeIp, cmd, undefined, { op: 'migration.v2v' }),
          hypervMount,
        )
        // appendLog queues per job, so the notes land in order.
        await Promise.all(resolution.notes.map(note => appendLog(jobId, note, "warn")))
        config.diskPaths = resolution.paths
      }
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 2: Prepare credentials ──
    let username = ""
    let host = ""

    // The password file is virt-v2v's input only: with the conversion off
    // (#1575) it is never written, so no secret stays on the node (the NFC
    // export opens its own SOAP session).
    const needsCredentials = convertGuest && (config.sourceType === "vcenter" ||
      (config.sourceType === "hyperv" && (!config.diskPaths || config.diskPaths.length === 0)))

    if (needsCredentials) {
      await appendLog(jobId, "Preparing source connection credentials...")

      const sourceConn = await prisma.connection.findUnique({
        where: { id: config.sourceConnectionId },
        select: { baseUrl: true, apiTokenEnc: true },
      })
      if (!sourceConn?.apiTokenEnc) {
        throw new Error("Source connection credentials not found")
      }

      const creds = decryptSecret(sourceConn.apiTokenEnc)
      const colonIdx = creds.indexOf(":")
      username = colonIdx > 0 ? creds.substring(0, colonIdx) : "root"
      const password = colonIdx > 0 ? creds.substring(colonIdx + 1) : creds

      // Extract host from baseUrl (strip protocol and port)
      try {
        const url = new URL(sourceConn.baseUrl)
        host = url.hostname
      } catch {
        // Fallback: strip protocol manually
        host = sourceConn.baseUrl
          .replace(/^https?:\/\//, "")
          .replace(/:\d+\/?$/, "")
          .split("/")[0]
      }

      // Write password file on the target node
      const writeCmd = `printf '%s' ${shellEscape(password)} > ${shellEscape(pwFile)} && chmod 600 ${shellEscape(pwFile)}`
      const writeResult = await executeSSH(config.targetConnectionId, nodeIp, writeCmd, undefined, { op: 'migration.v2v' })
      if (!writeResult.success) {
        throw new Error(`Failed to write password file: ${writeResult.error}`)
      }
      await appendLog(jobId, "Credentials prepared on target node", "success")
    }

    // esxi-direct (#317, lot 2): virt-v2v reads the .vmx itself, so this path
    // never needed the source disk list. The per-disk choices are positions in
    // that list, so when there are any it is read over SOAP from the ESXi host,
    // the same lookup the dispatcher made to route the job here; a failure is
    // fatal because the choices cannot be honoured by guessing. Without choices
    // nothing changes.
    if (config.sourceType === "esxi-direct" && !config.v2vRoot) await checkReportedSpace(jobId, config.guestDisks)
    if (config.sourceType === "esxi-direct" && hasDiskMappings) {
      const esxiConn = await prisma.connection.findUnique({
        where: { id: config.sourceConnectionId },
        select: { baseUrl: true, apiTokenEnc: true, insecureTLS: true },
      })
      if (!esxiConn?.apiTokenEnc) {
        throw new Error("The per-disk storage choices need the source VM's disk list, but the ESXi connection has no API credentials")
      }
      const esxiCreds = decryptSecret(esxiConn.apiTokenEnc)
      const esxiColon = esxiCreds.indexOf(":")
      const esxiApiUser = esxiColon > 0 ? esxiCreds.substring(0, esxiColon) : "root"
      const esxiApiPass = esxiColon > 0 ? esxiCreds.substring(esxiColon + 1) : esxiCreds
      await appendLog(jobId, "Reading the source disk list from the ESXi host for the per-disk storage choices...")
      const esxiSession = await soapLogin(esxiConn.baseUrl.replace(/\/$/, ""), esxiApiUser, esxiApiPass, esxiConn.insecureTLS)
      let esxiVmXml = ""
      try {
        esxiVmXml = await soapGetVmConfig(esxiSession, config.sourceVmId)
      } finally {
        await soapLogout(esxiSession).catch(() => {})
      }
      sourceDisks = parseVmConfig(esxiVmXml).disks
      await appendLog(jobId, `Source VM has ${sourceDisks.length} disk(s)`)
      await applyDiskPlan(sourceDisks)
    }

    // ── PHASE 2b: Prepare SSH credentials for esxi-direct source ──
    // virt-v2v -i vmx -it ssh invokes the system `ssh` to pull the .vmx + VMDKs.
    // We stage the source ESXi private key + a permissive ssh_config under a per-job
    // HOME directory and pass `HOME=<jobdir>` to virt-v2v so ssh picks up the right
    // identity without touching /root/.ssh.
    //
    // When the source connection was configured with password auth instead of a key,
    // we fall back to the same bootstrap pattern as pipeline.ts SSHFS Boot: generate a
    // one-shot keypair on the PVE node, ssh-copy-id-equivalent it via sshpass, verify
    // the key works, and let virt-v2v use it. Cleanup removes the deployed public key
    // from ESXi at job end (see cleanup section).
    if (config.sourceType === "esxi-direct") {
      await appendLog(jobId, "Preparing ESXi SSH credentials for virt-v2v...")
      const sourceConn = await prisma.connection.findUnique({
        where: { id: config.sourceConnectionId },
        select: { baseUrl: true, sshUser: true, sshPort: true, sshEnabled: true, sshKeyEnc: true, sshPassEnc: true, sshAuthMethod: true },
      })
      if (!sourceConn?.sshEnabled) {
        throw new Error("ESXi-direct migration via virt-v2v requires SSH enabled on the source ESXi connection.")
      }
      const hasStoredKey = !!sourceConn.sshKeyEnc
      const hasStoredPass = !!sourceConn.sshPassEnc
      if (!hasStoredKey && !hasStoredPass) {
        throw new Error("ESXi-direct migration via virt-v2v requires either an SSH key or a password on the source ESXi connection.")
      }
      username = sourceConn.sshUser || "root"
      try {
        host = new URL(sourceConn.baseUrl).hostname
      } catch {
        host = sourceConn.baseUrl.replace(/^https?:\/\//, "").replace(/:\d+\/?$/, "").split("/")[0]
      }
      const esxiSshPort = sourceConn.sshPort || 22

      const homeDir = `${tempBase}/v2v-home-${jobId}`
      const sshDir = `${homeDir}/.ssh`
      const keyPath = `${sshDir}/id_rsa`
      const configPath = `${sshDir}/config`
      // The ESXi host keys confirmed in ProxCenter, read before anything is
      // staged: an unconfirmed host stops the job before a secret moves.
      const perJobKnownHosts = `${sshDir}/known_hosts`
      const esxiTrust = await loadEsxiHostTrust(host, esxiSshPort, perJobKnownHosts)

      // mkdir + chmod the per-job .ssh directory
      const mkResult = await executeSSH(config.targetConnectionId, nodeIp,
        `mkdir -p ${shellEscape(sshDir)} && chmod 700 ${shellEscape(sshDir)}`, undefined, { op: 'migration.v2v' })
      if (!mkResult.success) throw new Error(`Failed to create ssh dir: ${mkResult.error || mkResult.output}`)
      const khStage = stageEsxiKnownHosts(esxiTrust)
      const khWrite = await executeSSH(config.targetConnectionId, nodeIp, khStage.command, 30_000, { op: 'migration.v2v', stdin: khStage.stdin })
      if (!khWrite.success) throw new Error(`Failed to write the ESXi host keys: ${khWrite.error || khWrite.output}`)
      const khProbe = await executeSSH(config.targetConnectionId, nodeIp, esxiHostKeyProbeCommand(perJobKnownHosts, username, host, esxiSshPort), undefined, { op: 'migration.v2v' })
      const khRefusal = esxiHostKeyFailure(esxiTrust.endpoint, khProbe.output, khProbe.error)
      if (khRefusal) throw new Error(khRefusal)
      await appendLog(jobId, `ESXi host key checked against ProxCenter: ${esxiTrust.keyTypes.join(", ")} of ${esxiTrust.endpoint}`, "info")

      if (hasStoredKey) {
        // Path A: admin configured a private key → use it as-is.
        const esxiKey = decryptSecret(sourceConn.sshKeyEnc!)
        const keyEscaped = esxiKey.replaceAll("'", String.raw`'\''`)
        const keyWrite = await executeSSH(config.targetConnectionId, nodeIp,
          `printf '%s' '${keyEscaped}' > ${shellEscape(keyPath)} && chmod 600 ${shellEscape(keyPath)}`, undefined, { op: 'migration.v2v' })
        if (!keyWrite.success) throw new Error(`Failed to write SSH key: ${keyWrite.error || keyWrite.output}`)
        await appendLog(jobId, "Using stored ESXi SSH key for virt-v2v", "info")
      } else {
        // Path B: only password auth stored → generate a one-shot keypair on the PVE
        // node, deploy the pubkey to ESXi via sshpass, then point virt-v2v at the
        // private key. Admins who
        // configured password SSH don't need to switch to key auth just for v2v.
        await appendLog(jobId, "No SSH key stored — generating a one-shot keypair and deploying to ESXi...", "info")
        const keyComment = `proxcenter-v2v-${jobId}`
        const genResult = await executeSSH(config.targetConnectionId, nodeIp,
          `ssh-keygen -t rsa -b 4096 -f ${shellEscape(keyPath)} -N '' -q -C ${shellEscape(keyComment)} 2>&1 && echo KEYGEN_OK`, undefined, { op: 'migration.v2v' })
        if (!genResult.success || !genResult.output?.includes("KEYGEN_OK")) {
          throw new Error(`Failed to generate temp SSH key: ${genResult.error || genResult.output}`)
        }
        const pubKeyResult = await executeSSH(config.targetConnectionId, nodeIp, `cat ${shellEscape(keyPath + ".pub")}`, undefined, { op: 'migration.v2v' })
        const pubKey = pubKeyResult.output?.trim()
        if (!pubKey) throw new Error("Failed to read generated public key")

        const esxiPass = decryptSecret(sourceConn.sshPassEnc!)
        const esxiSshOpts = `${esxiStrictSshOptions(perJobKnownHosts)} -o LogLevel=ERROR -o ConnectTimeout=15 -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PreferredAuthentications=keyboard-interactive,password`

        // ESXi keeps per-user authorized_keys under /etc/ssh/keys-<user>/ by default.
        // Some setups (nested ESXi, lab images) drop that dir and use ~/.ssh instead —
        // try both so we don't fail on non-default layouts. The login and the remote
        // command are escaped for both shells (the user and host come from the record).
        const deployCmd = sshpassEsxiCommand(esxiSshOpts, esxiSshPort, username, host, authorizedKeysDeployCommand(username, pubKey, "etc"))
        const deployResult = await executeSSH(config.targetConnectionId, nodeIp, deployCmd, undefined, { op: 'migration.v2v', stdin: esxiPasswordStdin(esxiPass) })
        let deployed = !!deployResult.output?.includes("DEPLOYED")
        const deployRefusal = esxiHostKeyFailure(esxiTrust.endpoint, deployResult.output, deployResult.error)
        if (deployRefusal) throw new Error(deployRefusal)
        if (!deployed) {
          const deployCmd2 = sshpassEsxiCommand(esxiSshOpts, esxiSshPort, username, host, authorizedKeysDeployCommand(username, pubKey, "home"))
          const deployResult2 = await executeSSH(config.targetConnectionId, nodeIp, deployCmd2, undefined, { op: 'migration.v2v', stdin: esxiPasswordStdin(esxiPass) })
          deployed = !!deployResult2.output?.includes("DEPLOYED")
        }
        if (!deployed) {
          throw new Error(`Failed to deploy temp SSH key to ESXi. Check that the ESXi SSH user (${username}) is allowed to write to /etc/ssh/keys-${username}/authorized_keys or ~/.ssh/authorized_keys.`)
        }

        // Verify the new key actually logs in before we hand off to virt-v2v.
        const verifyResult = await executeSSH(config.targetConnectionId, nodeIp,
          esxiKeyLoginProbeCommand(keyPath, `${esxiStrictSshOptions(perJobKnownHosts)} -o BatchMode=yes -o ConnectTimeout=10 -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PubkeyAcceptedAlgorithms=+ssh-rsa,ssh-ed25519`, esxiSshPort, username, host), undefined, { op: 'migration.v2v' })
        if (!verifyResult.output?.includes("KEYOK")) {
          const probeRefusal = esxiHostKeyFailure(esxiTrust.endpoint, verifyResult.output, verifyResult.error)
          if (probeRefusal) throw new Error(probeRefusal)
          throw new Error(`Deployed temp SSH key did not authenticate: ${verifyResult.output?.substring(0, 200) || verifyResult.error}`)
        }
        // Record what we pushed so cleanup can remove it from ESXi authorized_keys.
        esxiTempKeyBootstrap = { pubKey, esxiHost: host, esxiUser: username, esxiPort: esxiSshPort, esxiPass, knownHostsFile: perJobKnownHosts }
        await appendLog(jobId, "Temp SSH key deployed and verified on ESXi", "success")
      }

      // ssh config so the system `ssh` (used by virt-v2v for -i vmx) picks the
      // key, checks the ESXi host key against the confirmed one, and negotiates
      // ESXi-compatible algorithms (older ESXi requires ssh-rsa / DH-group14-sha1).
      const sshConfig = [
        `Host *`,
        ...esxiStrictSshConfigLines(perJobKnownHosts),
        `    IdentityFile ${keyPath}`,
        `    IdentitiesOnly yes`,
        `    LogLevel ERROR`,
        `    HostKeyAlgorithms +ssh-rsa,ssh-ed25519`,
        `    KexAlgorithms +diffie-hellman-group14-sha1,diffie-hellman-group14-sha256`,
        `    PubkeyAcceptedAlgorithms +ssh-rsa,ssh-ed25519`,
      ].join('\n')
      const configEscaped = sshConfig.replaceAll("'", String.raw`'\''`)
      const configWrite = await executeSSH(config.targetConnectionId, nodeIp,
        `printf '%s' '${configEscaped}' > ${shellEscape(configPath)} && chmod 600 ${shellEscape(configPath)}`, undefined, { op: 'migration.v2v' })
      if (!configWrite.success) throw new Error(`Failed to write ssh config: ${configWrite.error || configWrite.output}`)

      // virt-v2v reads the VMDK disks through `nbdkit ssh` which uses libssh, NOT the
      // system `ssh` binary. libssh ignores $HOME and resolves the user's homedir via
      // getpwuid(), so it always looks at /root/.ssh/known_hosts on the PVE node and
      // fails with "the host key is unknown" without an entry. The confirmed keys
      // are appended there (after dropping any older entry of the host, which would
      // read as a changed key), and cleanup removes them at job end.
      // Each step below is kept as a single-prefix executeSSH call so each command
      // matches a prefix in the orchestrator SSH allowlist (ssh_allowlist.go). Long
      // `;`-chained one-liners get 403'd when the first non-matching prefix hits.
      await executeSSH(config.targetConnectionId, nodeIp, `mkdir -p /root/.ssh && chmod 700 /root/.ssh`, undefined, { op: 'migration.v2v' })
      for (const name of knownHostsNames(host, esxiSshPort)) {
        await executeSSH(config.targetConnectionId, nodeIp,
          `ssh-keygen -R ${shellEscape(name)} -f /root/.ssh/known_hosts`, undefined, { op: 'migration.v2v' }).catch(() => undefined)
      }
      const seedRoot = await executeSSH(config.targetConnectionId, nodeIp,
        `umask 077; cat >> /root/.ssh/known_hosts`, 30_000, { op: 'migration.v2v', stdin: khStage.stdin })
      if (!seedRoot.success) {
        throw new Error(`Failed to seed /root/.ssh/known_hosts: ${seedRoot.error || seedRoot.output?.substring(0, 200)}. Required for nbdkit (virt-v2v's SSH disk transport) to verify the remote host.`)
      }
      esxiKnownHostsSeeded = { esxiHost: host, esxiPort: esxiSshPort }

      // Start a per-job ssh-agent holding the key. libssh (used by nbdkit-ssh)
      // honours SSH_AUTH_SOCK and auths via the agent regardless of $HOME —
      // avoiding a clobber of /root/.ssh/id_rsa if the admin already has one.
      //
      // `ssh-agent -a SOCK` (no -D) forks: child binds the socket, parent prints
      // shell-eval lines with SSH_AGENT_PID=N and exits. We parse the PID from
      // stdout and persist it to a pidfile for kill-on-cleanup.
      const agentSock = `${tempBase}/v2v-agent-${jobId}.sock`
      const agentPidFile = `${tempBase}/v2v-agent-${jobId}.pid`
      const agentStart = await executeSSH(config.targetConnectionId, nodeIp,
        `ssh-agent -a ${shellEscape(agentSock)}`, undefined, { op: 'migration.v2v' })
      if (!agentStart.success) {
        throw new Error(`Failed to start ssh-agent: ${agentStart.error || agentStart.output?.substring(0, 200)}`)
      }
      const agentPidMatch = /SSH_AGENT_PID=(\d+)/.exec(agentStart.output || "")
      if (!agentPidMatch) {
        throw new Error(`ssh-agent did not report a PID in stdout: ${agentStart.output?.substring(0, 200)}`)
      }
      const agentPid = agentPidMatch[1]
      await executeSSH(config.targetConnectionId, nodeIp,
        `printf '%s' ${shellEscape(agentPid)} > ${shellEscape(agentPidFile)}`, undefined, { op: 'migration.v2v' })

      const addKey = await executeSSH(config.targetConnectionId, nodeIp,
        `SSH_AUTH_SOCK=${shellEscape(agentSock)} ssh-add ${shellEscape(keyPath)}`, undefined, { op: 'migration.v2v' })
      if (!addKey.success) {
        throw new Error(`Failed to load key into ssh-agent: ${addKey.error || addKey.output?.substring(0, 200)}`)
      }
      esxiSshAgent = { sockPath: agentSock, pidPath: agentPidFile }

      await appendLog(jobId, `ESXi SSH identity loaded in per-job ssh-agent (for nbdkit/libssh)`, "success")
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 2.4: Nutanix source sizing ──
    // Read once from Prism Central whatever the disk path: virt-v2v -i disk has
    // no metadata, and without this every Nutanix VM lands with 1 vCPU / 2 GB.
    if (config.sourceType === "nutanix") {
      try {
        const { ntxClient } = await nutanixClientForConnection(prisma, config.sourceConnectionId)
        sourceSizing = nutanixSourceSizing(await ntxClient.getVM(config.sourceVmId))
      } catch (sizingErr: any) {
        await appendLog(jobId, `Could not read the source VM sizing from Prism Central: ${sizingErr?.message || String(sizingErr)}`, "warn")
      }
    }

    // ── PHASE 2.5: Nutanix disk download ──
    // If sourceType is nutanix and no diskPaths provided, download disks from Prism API
    if (config.sourceType === "nutanix" && (!config.diskPaths || config.diskPaths.length === 0)) {
      await appendLog(jobId, "Downloading disks from Nutanix Prism Central...")

      const { ntxClient, insecureTLS } = await nutanixClientForConnection(prisma, config.sourceConnectionId)

      // List disks for this VM
      const disks = await ntxClient.listDisks(config.sourceVmId)
      if (disks.length === 0) {
        throw new Error("No disks found on Nutanix VM")
      }
      nutanixDiskBytes = disks.reduce((sum, d) => sum + d.sizeBytes, 0)
      await appendLog(jobId, `Found ${disks.length} disk(s) to download: ${disks.map(d => `${d.uuid} (${d.volumeGroupUuid ? 'VG' : 'direct'}, ${(d.sizeBytes / 1073741824).toFixed(1)} GB)`).join(', ')}`)

      // Prepare download directory on target node
      const downloadDir = `${tempBase}/nutanix-${jobId}`
      await executeSSH(config.targetConnectionId, nodeIp, `mkdir -p ${shellEscape(downloadDir)}`, undefined, { op: 'migration.v2v' })

      const diskPaths: string[] = []

      for (let i = 0; i < disks.length; i++) {
        const disk = disks[i]
        if (isCancelled(jobId)) throw new Error("Migration cancelled")

        const imageName = `proxcenter-mig-${jobId}-disk${i}`
        await appendLog(jobId, `Creating image from disk ${i + 1} (${(disk.sizeBytes / 1073741824).toFixed(1)} GB)...`)

        // Create image from disk via Prism API
        const { imageUuid, taskUuid } = await ntxClient.createDiskImage(
          config.sourceVmId,
          disk.uuid,
          imageName,
          !!disk.volumeGroupUuid
        )
        nutanixImageUuids.push(imageUuid)

        // Wait for image creation task to complete
        if (taskUuid) {
          await appendLog(jobId, `Waiting for image creation task ${taskUuid}...`)
          await ntxClient.waitForTask(taskUuid)
        }
        await appendLog(jobId, `Image created: ${imageUuid}`, "success")

        // Download the image to the target Proxmox node via curl
        const downloadUrl = ntxClient.getDiskDownloadUrl(imageUuid)
        const authHeader = ntxClient.getAuthHeader()
        const diskPath = `${downloadDir}/disk-${i}.raw`

        // Launch curl in background via nohup
        // Credentials stored in a curl config file (chmod 600), deleted after download
        const curlCfg = `${downloadDir}/.curlcfg-${i}`
        await appendLog(jobId, `Downloading disk ${i + 1} to ${diskPath} (${(disk.sizeBytes / 1073741824).toFixed(1)} GB)...`)

        // Write curl config file with auth header (restricted permissions)
        // Quoted for curl's own config syntax: a quote or line break in a value from
        // Prism must not add a directive (an `output` elsewhere is a root file write).
        const cfgContent = `header = ${curlConfigQuoted(`Authorization: ${authHeader}`)}\noutput = ${curlConfigQuoted(diskPath)}\nurl = ${curlConfigQuoted(downloadUrl)}\nsilent\n${insecureTLS ? "insecure" : ""}`
        const writeCfg = await executeSSH(config.targetConnectionId, nodeIp,
          `printf '%s' ${shellEscape(cfgContent)} > ${shellEscape(curlCfg)} && chmod 600 ${shellEscape(curlCfg)}`, undefined, { op: 'migration.v2v' })
        if (!writeCfg.success) {
          throw new Error(`Failed to write curl config: ${writeCfg.error}`)
        }

        // Launch curl in background, delete config file after completion
        // The inner command is one argument to bash: inside "..." the outer shell
        // would still expand `$(...)` found in the (request-supplied) temp path.
        const downloadInner = `curl -K ${shellEscape(curlCfg)} && rm -f ${shellEscape(curlCfg)} && echo done > ${shellEscape(`${diskPath}.complete`)}`
        // In a process group of its own, so a cancel or a stall stops curl
        // instead of leaving it downloading into a removed directory (roadmap#217).
        const launchResult = await executeSSH(config.targetConnectionId, nodeIp, detachedProcessGroupCommand(downloadInner), undefined, { op: 'migration.v2v' })
        const curlPid = parseBackgroundPid(launchResult.output)
        if (!launchResult.success || !curlPid) {
          throw new Error(`Failed to start disk ${i + 1} download: ${launchResult.error || launchResult.output}`)
        }
        const stopDownload = () =>
          executeSSH(config.targetConnectionId, nodeIp, stopProcessGroupCommand(curlPid, 5), V2V_STOP_SSH_TIMEOUT_MS, { op: 'migration.v2v' }).catch(() => {})

        // Poll download progress until complete
        const expectedSize = disk.sizeBytes
        let lastLoggedPct = -1
        let lastSize = 0
        let stallCount = 0
        const maxStallChecks = 60 // 60 * 5s = 5 minutes without progress = stalled
        while (true) {
          if (isCancelled(jobId)) {
            await stopDownload()
            throw new Error("Migration cancelled")
          }
          await new Promise(r => setTimeout(r, 5000))

          // Check if download completed
          const completeCheck = await executeSSH(config.targetConnectionId, nodeIp,
            `test -f ${shellEscape(diskPath)}.complete && echo yes || echo no`, undefined, { op: 'migration.v2v' })
          if (completeCheck.output?.trim() === "yes") break

          // Check file size progress
          const statResult = await executeSSH(config.targetConnectionId, nodeIp,
            `stat -c '%s' ${shellEscape(diskPath)} 2>/dev/null || echo 0`, undefined, { op: 'migration.v2v' })
          const currentSize = Number(statResult.output?.trim() || "0")

          // Detect stalled download
          if (currentSize === lastSize) {
            stallCount++
            if (stallCount >= maxStallChecks) {
              await stopDownload()
              throw new Error(`Disk ${i + 1} download stalled: no progress for 5 minutes at ${(currentSize / 1073741824).toFixed(1)} GB`)
            }
          } else {
            stallCount = 0
            lastSize = currentSize
          }

          // Log progress and update global progress bar
          // Download phase = first 50% of total progress, split across disks
          if (expectedSize > 0) {
            const diskPct = Math.round((currentSize / expectedSize) * 100)
            if (diskPct > lastLoggedPct + 9) {
              await appendLog(jobId, `Disk ${i + 1} download: ${diskPct}% (${(currentSize / 1073741824).toFixed(1)} GB)`)
              lastLoggedPct = diskPct
            }
            const totalDisks = disks.length
            const perDiskWeight = 50 / totalDisks
            const globalPct = Math.round((i * perDiskWeight) + (diskPct / 100) * perDiskWeight)
            await prisma.migrationJob.update({ where: { id: jobId }, data: { progress: globalPct } })
          }
        }

        // Verify file size
        const statResult = await executeSSH(config.targetConnectionId, nodeIp, `stat -c '%s' ${shellEscape(diskPath)}`, undefined, { op: 'migration.v2v' })
        if (!statResult.success || !statResult.output?.trim() || statResult.output.trim() === "0") {
          throw new Error(`Downloaded disk file is empty or missing: ${diskPath}`)
        }
        const fileSize = Number(statResult.output.trim())
        await appendLog(jobId, `Disk ${i + 1} downloaded: ${(fileSize / 1073741824).toFixed(1)} GB`, "success")

        // complete marker cleaned up with the nutanix download dir at end of pipeline

        // Prism serves the raw content of the disk. A file smaller than the
        // disk is not that content: taken as qcow2 when it is one that stands
        // alone, and named so, since the name gives the format from here on.
        let sourceFile = diskPath
        if (fileSize < disk.sizeBytes) {
          const info = await executeSSH(config.targetConnectionId, nodeIp, qcow2InfoCommand(diskPath), undefined, { op: 'migration.v2v' })
          if (isStandaloneQcow2(info.output)) {
            sourceFile = `${downloadDir}/disk-${i}.qcow2`
            const renamed = await executeSSH(config.targetConnectionId, nodeIp, `mv -f ${shellEscape(diskPath)} ${shellEscape(sourceFile)}`, undefined, { op: 'migration.v2v' })
            if (!renamed.success) throw new Error(`Could not rename ${diskPath}: ${renamed.error || renamed.output}`)
          } else {
            await appendLog(jobId, `Disk ${i + 1}: the file downloaded (${fileSize} bytes) is smaller than the disk (${disk.sizeBytes} bytes); read as raw`, "warn")
          }
        }
        diskPaths.push(sourceFile)
      }

      // Set diskPaths on config for the virt-v2v step
      config.diskPaths = diskPaths
      await appendLog(jobId, `All ${diskPaths.length} disk(s) downloaded from Nutanix`, "success")
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 2.7: NFC export (vCenter source — every VM, every datastore) ──
    // We used to branch here on "is this VM on vSAN?" and only route the NFC
    // transport for vSAN disks, letting non-vSAN VMs fall through to virt-v2v's
    // default vpx:// + HTTP /folder/ path. Real-world testing showed vpx:// is
    // DRAMATICALLY slower than NFC on every datastore type we tested (VMFS
    // included): the HTTP /folder/ API isn't optimised for streaming so each
    // block read is an independent HTTPS request — "Inspecting the source"
    // phase alone can take 15+ minutes on a VM that NFC downloads in 5 minutes
    // total. NFC (HttpNfcLease) is the canonical VMware transfer API and
    // supports every datastore (VMFS, NFS, vSAN) uniformly.
    //
    // So now: vCenter → always NFC. One code path, one set of dependencies
    // (nbdkit + libnbd-bin, auto-installed below), predictable performance.
    if (config.sourceType === "vcenter") {
      const sourceConn = await prisma.connection.findUnique({
        where: { id: config.sourceConnectionId },
        select: { baseUrl: true, apiTokenEnc: true, insecureTLS: true },
      })
      if (!sourceConn?.apiTokenEnc) {
        throw new Error("vCenter source connection credentials not found")
      }
      const sourceCreds = decryptSecret(sourceConn.apiTokenEnc)
      const credColon = sourceCreds.indexOf(":")
      const soapUser = credColon > 0 ? sourceCreds.substring(0, credColon) : "root"
      const soapPass = credColon > 0 ? sourceCreds.substring(credColon + 1) : sourceCreds
      const soapBaseUrl = sourceConn.baseUrl.replace(/\/$/, "")

      await appendLog(jobId, "Opening SOAP session to vCenter for NFC export...")
      vmwareSession = await soapLogin(soapBaseUrl, soapUser, soapPass, sourceConn.insecureTLS)

      const vmConfigXml = await soapGetVmConfig(vmwareSession, config.sourceVmId)
      sourceVmwareConfig = parseVmConfig(vmConfigXml)
      if (convertGuest && !config.v2vRoot) await checkReportedSpace(jobId, sourceVmwareConfig.guestDisks)
      // Port group names of distributed-switch NICs, for the bulk network table (ui#1333).
      await soapNameDistributedNics(vmwareSession, sourceVmwareConfig.nics)
      const datastoreNames = sourceVmwareConfig.disks.map(d => d.datastoreName).filter(Boolean)
      await appendLog(
        jobId,
        `Source VM has ${sourceVmwareConfig.disks.length} disk(s) on datastores: ` +
        `${datastoreNames.join(", ") || "(none parsed)"}. Using NFC transport (vCenter canonical API).`,
      )
      // vTPM awareness (roadmap#1): the TPM state stays in vSphere; the target
      // gets an empty TPM 2.0 and the operator needs the BitLocker recovery key.
      if (sourceVmwareConfig.hasVtpm) await appendLog(jobId, vtpmPreflightWarning(), "warn")
      // The per-disk choices index this list (#317, lot 2); resolving their
      // storages now fails before the download rather than after it.
      sourceDisks = sourceVmwareConfig.disks
      await applyDiskPlan(sourceDisks)

      // virt-v2v's `-i disk` / `-i libvirtxml` input modes need two Debian
      // packages: nbdkit (exposes the local VMDK over NBD during opening /
      // inspection) and libnbd-bin (provides `nbdcopy`, used during disk
      // copy). Missing nbdcopy is only reported AFTER the multi-GB NFC
      // download and the full OS conversion, the worst place to fail. Auto-
      // install upfront so the user doesn't waste a long download.
      const depsCheck = await executeSSH(
        config.targetConnectionId,
        nodeIp,
        "which nbdkit >/dev/null 2>&1 && which nbdcopy >/dev/null 2>&1 && echo ok || echo missing", undefined, { op: 'migration.v2v' },
      )
      if (depsCheck.output?.trim() !== "ok") {
        await appendLog(
          jobId,
          "nbdkit or libnbd-bin missing on target node; auto-installing (required for virt-v2v NFC path)...",
          "warn",
        )
        const install = await executeSSH(
          config.targetConnectionId,
          nodeIp,
          // `|| true`: the enterprise-repo 401 of an unsubscribed node must not
          // block a package that lives in Debian main.
          "apt-get update -qq || true; apt-get install -y nbdkit libnbd-bin", undefined, { op: 'migration.v2v' },
        )
        if (!install.success) {
          throw new Error(
            `Failed to auto-install nbdkit + libnbd-bin: ${install.error || install.output?.substring(0, 300)}. ` +
            `Install manually on the Proxmox node: apt install nbdkit libnbd-bin`,
          )
        }
        await appendLog(jobId, "nbdkit + libnbd-bin installed successfully", "success")
      }

      // Live migration pre-NFC: take a snapshot of the running VM so the
      // transfer runs while the VM keeps serving traffic. vCenter routes the
      // NFC export through the snapshot's frozen VMDKs, writes during the
      // transfer accumulate in the delta and are discarded when we power off
      // + remove the snapshot right before virt-v2v runs.
      const isLive = config.migrationType === "live" && config.sourceType === "vcenter"
      if (isLive && sourceVmwareConfig.powerState === "poweredOn") {
        const snapName = `proxcenter-live-${jobId.slice(-12)}`
        const guestNameLower = (sourceVmwareConfig.guestOS || sourceVmwareConfig.guestId || "").toLowerCase()
        const isWindowsGuest = guestNameLower.includes("windows")

        // Pre-flight guard for Windows live migration: without running VMware
        // Tools, VSS can't run in the guest, vCenter accepts quiesce=true but
        // silently falls back to a crash-consistent snapshot, and virt-v2v
        // will fail 10+ minutes later with "filesystem was mounted read-only"
        // because the NTFS dirty flag is set on the captured disk. Better to
        // fail fast with a clear actionable message.
        if (isWindowsGuest) {
          const toolsRunning = sourceVmwareConfig.toolsRunningStatus === "guestToolsRunning"
          const toolsInstalled = sourceVmwareConfig.toolsStatus && sourceVmwareConfig.toolsStatus !== "toolsNotInstalled"
          if (!toolsRunning || !toolsInstalled) {
            throw new Error(
              `Live migration of a Windows guest requires VMware Tools to be installed AND running ` +
              `in the source VM (VSS quiesce is the only way to capture a clean NTFS snapshot while ` +
              `the VM keeps running). Current state: toolsStatus="${sourceVmwareConfig.toolsStatus || "unknown"}", ` +
              `toolsRunningStatus="${sourceVmwareConfig.toolsRunningStatus || "unknown"}". ` +
              `Options: 1) Install VMware Tools on the guest and retry, OR 2) shut the VM down ` +
              `(\`powercfg /h off\` then \`shutdown /s /f /t 0\` inside Windows) and use Offline migration.`,
            )
          }
        }

        // Quiesce only for Windows. On Linux open-vm-tools CAN quiesce via
        // freeze/thaw hooks but it rarely adds value and the failure modes
        // are noisier than a crash-consistent snapshot. For Windows it's
        // mandatory because the NTFS dirty flag blocks virt-v2v otherwise.
        const wantsQuiesce = isWindowsGuest
        await appendLog(
          jobId,
          `Live migration: creating snapshot "${snapName}" on source VM (VM stays running${wantsQuiesce ? ", quiescing via VMware Tools" : ""})...`,
        )
        try {
          liveSnapshotMor = await soapCreateSnapshot(
            vmwareSession,
            config.sourceVmId,
            snapName,
            "ProxCenter live migration snapshot - do not delete manually",
            wantsQuiesce,
          )
          await appendLog(jobId, `Snapshot created (mor: ${liveSnapshotMor})`, "success")
          // Verify VSS actually quiesced the snapshot when we asked for it.
          // vCenter silently falls back to a crash-consistent snapshot when
          // VSS fails (Tools unresponsive, VSS writers broken, etc.) and the
          // CreateSnapshot task still succeeds. Reading config.quiesced on
          // the snapshot MOR is the only reliable way to detect the fallback.
          if (wantsQuiesce) {
            const actuallyQuiesced = await soapGetSnapshotQuiesced(vmwareSession, liveSnapshotMor)
            if (!actuallyQuiesced) {
              await appendLog(
                jobId,
                `WARNING: snapshot reports quiesced=false despite quiesce=true request. VSS silently fell ` +
                `back to crash-consistent. Most likely cause: VMware Tools absent, stopped, or VSS writers ` +
                `broken in the guest. The captured NTFS will have the dirty flag set and virt-v2v will ` +
                `very likely fail at conversion. Continuing anyway; if conversion fails, install/repair ` +
                `VMware Tools in the guest and retry, or use Offline migration after \`powercfg /h off\` + ` +
                `\`shutdown /s /f /t 0\` inside Windows.`,
                "warn",
              )
            } else {
              await appendLog(jobId, "VSS quiesce confirmed (snapshot.quiesced=true)", "success")
            }
          }
        } catch (snapErr: any) {
          const errMsg = snapErr?.message || String(snapErr)
          // If quiesce failed (VMware Tools not installed / not responding),
          // fall back to an un-quiesced snapshot. Log a clear warn so the
          // user knows the resulting VMDKs may still have the dirty flag
          // (and our ntfsfix recovery path will try to clean them up).
          if (wantsQuiesce && /quiesce|VMware Tools|VSS/i.test(errMsg)) {
            await appendLog(
              jobId,
              `Quiesced snapshot failed (${errMsg.split("\n")[0]}). Falling back to crash-consistent snapshot; ` +
              `NTFS may be dirty and require ntfsfix during conversion.`,
              "warn",
            )
            try {
              liveSnapshotMor = await soapCreateSnapshot(
                vmwareSession,
                config.sourceVmId,
                snapName,
                "ProxCenter live migration snapshot (crash-consistent fallback)",
                false,
              )
              await appendLog(jobId, `Snapshot created without quiesce (mor: ${liveSnapshotMor})`, "warn")
            } catch (fallbackErr: any) {
              throw new Error(
                `Live migration requires snapshotting the source VM, but both quiesced and crash-consistent ` +
                `CreateSnapshot_Task calls failed. Quiesce error: ${errMsg}. Fallback error: ` +
                `${fallbackErr?.message || String(fallbackErr)}. Retry with cold migration.`,
              )
            }
          } else {
            throw new Error(
              `Live migration requires snapshotting the source VM, but CreateSnapshot_Task failed: ` +
              `${errMsg}. Retry with a cold migration, or fix the source VM state (existing snapshot ` +
              `chain in a bad state, datastore full, vSAN object issues).`,
            )
          }
        }
      } else if (isLive && sourceVmwareConfig.powerState !== "poweredOn") {
        await appendLog(
          jobId,
          `Live migration requested but source VM is ${sourceVmwareConfig.powerState}; running the cold path (no snapshot needed).`,
          "info",
        )
      }

      // Reset to the transferring phase since NFC download is the bulk of the work.
      await updateJob(jobId, "transferring", { progress: 0 })
      const onNode = (cmd: string) => executeSSH(config.targetConnectionId, nodeIp, cmd, undefined, { op: 'migration.v2v' })
      // qemu-img and virt-v2v follow the parent and the extents a VMDK names:
      // a download that names another file would be filled with one of the node.
      // A disk decoded to raw names nothing, and is only ever opened as raw.
      const refuseForeignVmdk = async (path: string) => {
        if (diskFormatOf(path) !== "vmdk") return
        const info = await onNode(vmdkInfoCommand(path))
        if (!isStandaloneVmdk(info.output, path)) {
          throw new Error(`The disk downloaded as ${path} cannot be read, or names another file: ${(info.output ?? "").slice(0, 300)}`)
        }
      }
      // Without a sure figure from VMware Tools, virt-v2v would refuse a nearly full
      // system drive only once every disk is there: look as soon as the first
      // one is (discussion 1657). A pinned root may live on another disk, and a
      // single-disk VM goes straight to virt-v2v.
      const checkSystemDisk = async ({ index, total, path }: { index: number; total: number; path: string }) => {
        if (index !== 0 || total < 2) return
        await refuseForeignVmdk(path)
        const space = await checkSystemDriveSpace(onNode, tempDir, path)
        if (space?.ok === false) throw new Error(`Stopped without waiting for the other disks: ${space.cause}. ${LOW_GUEST_SPACE_ADVICE}`)
        await appendLog(jobId, space
          ? `Free space on the guest's system drive checked: ${(space.freeMb / 1024).toFixed(1)} GB, enough for the conversion`
          : "The free space inside the guest could not be read from its first disk; virt-v2v checks it before the conversion")
      }
      nfcDownloadedDisks = await runVcenterNfcExport({
        jobId,
        targetConnectionId: config.targetConnectionId,
        sourceVmId: config.sourceVmId,
        nodeIp,
        nodeName: config.targetNode,
        session: vmwareSession,
        // Source VMDKs land on the TEMP storage even in direct-write mode:
        // only the converted output moves to the target storage (#292).
        outputDir: tempDir,
        sourceVmwareConfig,
        snapshotMor: liveSnapshotMor,
        // The NFC transfer occupies 0..50% of the migration, leaving 50..100%
        // for the virt-v2v conversion and the import.
        band: { offset: 0, scale: 50 },
        concurrency: resolveNfcConcurrency(config.nfcConcurrency),
        onDiskReady: convertGuest && !config.v2vRoot && reportedSystemDrive(sourceVmwareConfig.guestDisks)?.room !== "enough" ? checkSystemDisk : undefined,
      }, { appendLog, updateJob, isCancelled })
      for (const path of nfcDownloadedDisks) await refuseForeignVmdk(path)

      // Live migration cutover: all disks are on the PVE node now, so we can
      // power off the source (downtime starts HERE, not at migration start)
      // and remove our snapshot before handing off to virt-v2v. Everything
      // the guest writes from now until it boots on Proxmox is lost, which
      // is expected migration semantics.
      if (liveSnapshotMor) {
        const downtimeStart = Date.now()
        await appendLog(jobId, "Live cutover: all disks transferred, powering off source VM (downtime starts now)...", "warn")
        try {
          await soapPowerOffVm(vmwareSession, config.sourceVmId)
          livePoweredOff = true
          await appendLog(jobId, `Source VM powered off (downtime so far: ${((Date.now() - downtimeStart) / 1000).toFixed(1)}s)`, "success")
        } catch (powerErr: any) {
          // Power-off failed: we cannot safely remove the snapshot while the
          // VM keeps running and committing writes to it. Surface clearly.
          throw new Error(
            `Live cutover: failed to power off source VM: ${powerErr?.message || String(powerErr)}. ` +
            `The ProxCenter snapshot is still active on the source; remove it manually via vCenter once ` +
            `the VM is powered off.`,
          )
        }
        try {
          // The source is already powered off here: this wait IS guest downtime,
          // so it stays bounded instead of inheriting the multi-hour merge budget.
          await soapRemoveSnapshot(vmwareSession, liveSnapshotMor, true, { timeoutMs: SNAPSHOT_REMOVE_TERMINAL_TIMEOUT_MS })
          await appendLog(jobId, "Source snapshot removed", "success")
          liveSnapshotMor = null
        } catch (snapErr: any) {
          // Non-fatal: the VM is off, the snapshot stays but has no active
          // writes; a user can manually consolidate it via vCenter later.
          await appendLog(
            jobId,
            `Warning: failed to remove snapshot after power off: ${snapErr?.message || String(snapErr)}. ` +
            `Remove it manually via vCenter (VM "${config.sourceVmName}" > Snapshots > Delete All).`,
            "warn",
          )
        }
      }

      // SOAP session is no longer needed past this point: the NFC lease has
      // been finalised inside runVcenterNfcExport(). Close it now to release
      // the vCenter session slot rather than holding it for the long virt-v2v
      // conversion that follows.
      await soapLogout(vmwareSession).catch(() => {})
      vmwareSession = null
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 3: Create VM shell ──
    await updateJob(jobId, "creating_vm")
    if (config.targetVmid !== undefined) {
      targetVmid = config.targetVmid
      await appendLog(jobId, `Using user-specified VMID ${targetVmid}`)
    } else {
      await appendLog(jobId, "Allocating VMID on Proxmox cluster...")
      targetVmid = await reserveTargetVmid(pveConn, config.targetConnectionId, jobId)
      await appendLog(jobId, `Allocated VMID ${targetVmid}`)
    }
    await updateJob(jobId, "creating_vm", { targetVmid })

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 4: Execute virt-v2v ──
    // Guest conversion off (#1575): the downloaded disks are written as they
    // are where Phase 6 expects the converted images, and the VM gets hardware
    // the untouched guest has drivers for (Phase 5 and 6).
    let isWindowsVm = false
    if (!convertGuest) {
      if (nfcDownloadedDisks.length === 0) throw new Error("No downloaded disk to import")
      isWindowsVm = sourceVmwareConfig ? isWindowsSource(sourceVmwareConfig) : false
      await stageUnconvertedDisks({
        downloadedDisks: nfcDownloadedDisks,
        largestDiskBytes: Math.max(0, ...(sourceVmwareConfig?.disks ?? []).map(d => d.capacityBytes)),
        outputDir,
        format: v2vOutputFormat(directWriteDir),
        exec: (cmd, timeoutMs) => executeSSH(config.targetConnectionId, nodeIp, cmd, timeoutMs, { op: 'migration.v2v' }),
        log: (m, level) => appendLog(jobId, m, level),
      })
      if (isWindowsVm) {
        await appendLog(jobId, "Windows guest: boot disk on SATA and e1000 NICs, whose drivers are built into Windows. Install the VirtIO drivers from the virtio-win ISO afterwards for better disk and network performance and to bring up any VirtIO SCSI data disks.", "warn")
      }
    } else {
      // Don't reset progress for Nutanix or vSAN-NFC (download phase already at 50%).
      const hasDownloadPhase = config.sourceType === "nutanix" || nfcDownloadedDisks.length > 0
      if (!hasDownloadPhase) {
        await updateJob(jobId, "transferring", { progress: 0 })
      }
      await appendLog(jobId, `Starting virt-v2v conversion (source: ${config.sourceType}, VM: "${config.sourceVmName}"${nfcDownloadedDisks.length > 0 ? ", transport: NFC" : ""})...`)

      // Multi-disk NFC path: synthesize a libvirt domain XML before we ask
      // virt-v2v to consume the downloaded VMDKs. virt-v2v's -i disk can only
      // ingest one disk, so for 2+ disks we switch to -i libvirtxml pointing at
      // an XML we write ourselves using the source VM's metadata from SOAP.
      let libvirtXmlPath: string | undefined
      const sourceFiles = nfcDownloadedDisks.length > 0
        ? nfcDownloadedDisks
        : (config.sourceType === "hyperv" || config.sourceType === "nutanix") ? config.diskPaths ?? [] : []
      if (nfcDownloadedDisks.length > 1 || haveSeveralFormats(sourceFiles)) {
        // In the temp dir (the NFC export already created it), NOT in the
        // conversion output dir: Phase 5 does `cat <outputDir>/*.xml` and must
        // only ever see virt-v2v's own output XML (#292).
        libvirtXmlPath = `${tempDir}/vm.xml`
        const xml = buildSynthesizedLibvirtXml(
          config.sourceVmName,
          sourceVmwareConfig?.memoryMB || 1024,
          sourceVmwareConfig?.numCPU || 1,
          sourceFiles,
        )
        if (nfcDownloadedDisks.length === 0) {
          await executeSSH(config.targetConnectionId, nodeIp, `mkdir -p ${shellEscape(tempDir)}`, undefined, { op: 'migration.v2v' })
        }
        await appendLog(jobId, `${nfcDownloadedDisks.length > 0 ? "Multi-disk NFC path" : "Source disks of several formats"}: writing synthesized libvirt domain XML for ${sourceFiles.length} disks to ${libvirtXmlPath}`, "info")
        const writeXml = await executeSSH(
          config.targetConnectionId,
          nodeIp,
          `printf '%s' ${shellEscape(xml)} > ${shellEscape(libvirtXmlPath)}`, undefined, { op: 'migration.v2v' },
        )
        if (!writeXml.success) {
          throw new Error(`Failed to write synthesized libvirt XML on target node: ${writeXml.error || writeXml.output}`)
        }
      }

      // Root filesystem pinned by the user in the migration dialog, for the
      // guests our automatic selection cannot resolve (genuine multi-boot).
      // Rejected loudly rather than silently ignored: a typo here would send the
      // job back into the interactive prompt it is meant to avoid.
      const pinnedRoot = sanitizeV2vRoot(config.v2vRoot)
      if (config.v2vRoot && !pinnedRoot) {
        throw new Error(
          `Invalid root filesystem "${config.v2vRoot}". Expected a device or subvolume name ` +
          `exactly as printed by virt-v2v, for example /dev/system/root or ` +
          `btrfsvol:/dev/system/root/@/.snapshots/328/snapshot.`,
        )
      }
      if (pinnedRoot) {
        await appendLog(jobId, `Converting the root filesystem pinned in the migration options: ${pinnedRoot}`)
      }

      const v2vCommand = buildV2vCommand(
        jobId,
        config,
        username,
        host,
        supportsBlockDriver,
        // When NFC export ran, virt-v2v consumes the local VMDK files instead of
        // talking to vCenter. Empty array (the default) keeps the legacy vpx://
        // path for non-vSAN vCenter VMs and for hyperv/nutanix sources.
        nfcDownloadedDisks.length > 0 ? nfcDownloadedDisks : undefined,
        libvirtXmlPath,
        pinnedRoot || undefined,
        directWriteDir || undefined,
      )
      await appendLog(jobId, `Running virt-v2v on ${config.targetNode}...`)

      // virt-v2v is launched in the background via runVirtV2vWithProgress so we
      // don't hit the 30s SSH timeout and get live progress updates parsed from
      // --machine-readable events. Any arbitrary timeout we'd pick here (1h? 4h?)
      // would be wrong for some real-world VM size/link combination; background
      // execution with an exit marker removes the cap entirely.
      const v2vProgressOffset = hasDownloadPhase ? 50 : 0
      const v2vProgressScale = hasDownloadPhase ? 50 : 100
      const sourceDiskBytes = nutanixDiskBytes ||
        (sourceVmwareConfig?.disks ?? []).reduce((sum, d) => sum + d.capacityBytes, 0)
      let v2vResult = await runVirtV2vWithProgress(
        jobId,
        config,
        nodeIp,
        v2vCommand,
        v2vProgressOffset,
        v2vProgressScale,
        directWriteDir || undefined,
        sourceDiskBytes,
      )

      // Parse progress from output
      if (v2vResult.output) {
        await processV2vOutput(jobId, v2vResult.output, hasDownloadPhase ? 50 : 0, hasDownloadPhase ? 50 : 100)
      }

      // ── Multi-boot recovery (#738) ──
      // virt-v2v's default is `--root ask`: when guest inspection finds more than
      // one bootable root it prints a numbered list and waits on stdin, so a
      // detached run dies with `exception: End_of_file` right after inspection.
      // Every SLES/openSUSE guest using btrfs snapper snapshots hits this without
      // being multi-boot at all, because each snapshot subvolume inspects as its
      // own operating system.
      //
      // Two outcomes, both ending in a single retry with an explicit `--root`:
      // either the list leaves exactly one plausible system and we pick it
      // ourselves, or several remain and the job parks until an operator chooses.
      // Cheap on every input path: the prompt comes during inspection, before any
      // data is copied, and on the NFC path the source VMDKs are already on the
      // node so nothing is ever downloaded twice.
      let multiBootHint = ""
      {
        const rootPlan = planV2vRootRetry({
          failed: !v2vResult.success,
          output: v2vResult.output || "",
          pinnedRoot,
        })
        if (rootPlan.action !== "none") {
          for (const line of rootPlan.logs) {
            await appendLog(jobId, line, "warn")
          }
        }
        let retryRoot: string | null = null
        if (rootPlan.action === "retry") {
          retryRoot = rootPlan.device
        } else if (rootPlan.action === "hint") {
          // Several plausible systems: converting the wrong one would produce a VM
          // that does not boot, so the operator decides. Kept as the error hint too,
          // in case nobody answers before the gate expires.
          multiBootHint = rootPlan.hint
          retryRoot = await awaitOperatorRootChoice(jobId, rootPlan.candidates)
        }
        if (retryRoot) {
          // Drop the partial converted disks of the failed attempt: Phase 6 lists
          // everything in outputDir that is not a .xml/.vmdk and would otherwise
          // attach a truncated leftover as an extra disk. Since #292 the NFC
          // source VMDKs and the synthesized vm.xml live in the temp directory,
          // but the narrow `*-sd?` pattern (virt-v2v's -o local naming) is kept:
          // in non-direct-write mode outputDir IS the temp directory and those
          // inputs must survive the retry.
          await executeSSH(
            config.targetConnectionId,
            nodeIp,
            `find ${shellEscape(outputDir)} -maxdepth 1 -name '*-sd?' -type f -delete`, undefined, { op: 'migration.v2v' },
          ).catch(() => {})
          const retryCommand = buildV2vCommand(
            jobId,
            config,
            username,
            host,
            supportsBlockDriver,
            nfcDownloadedDisks.length > 0 ? nfcDownloadedDisks : undefined,
            libvirtXmlPath,
            retryRoot,
            directWriteDir || undefined,
          )
          v2vResult = await runVirtV2vWithProgress(
            jobId,
            config,
            nodeIp,
            retryCommand,
            v2vProgressOffset,
            v2vProgressScale,
            directWriteDir || undefined,
            sourceDiskBytes,
          )
          if (v2vResult.output) {
            await processV2vOutput(jobId, v2vResult.output, v2vProgressOffset, v2vProgressScale)
          }
        }
      }

      // NTFS dirty-flag detection is kept only for the error-hint logic below:
      // if virt-v2v fails with this pattern, we enrich the thrown error with a
      // clear actionable message. We intentionally do NOT try to preprocess the
      // disk (ntfsfix / qemu-nbd / ntfs-3g force mount chain) here anymore:
      // libguestfs refuses dirty-NTFS RW mounts by design (safety against data
      // loss) and our pre-processing attempts proved unreliable across different
      // guest Windows versions and tool stacks. The correct fix lives on the
      // source side: a clean Windows shutdown (powercfg /h off + shutdown /s /f)
      // for the Offline path, or running VMware Tools in the guest so VSS can
      // quiesce the snapshot for the Live path.
      const isNtfsError = !v2vResult.success && v2vResult.output &&
        /read.only|not cleanly unmounted|ntfs.*dirty|mounted read.only|windows hibernat|Fast Restart/i.test(v2vResult.output)

      // Clean up password file regardless of result
      if (needsCredentials) {
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(pwFile)}`, undefined, { op: 'migration.v2v' }).catch(() => {})
      }

      // EL10 on a CPU type below x86-64-v3 does not boot (#1000): the inspection
      // names the guest's version, whatever the source hypervisor said.
      const el10Warning = v2vResult.success ? el10InspectionWarning(v2vResult.output || "", config.cpuType) : null
      if (el10Warning) await appendLog(jobId, el10Warning, "warn")
      if (!v2vResult.success) {
        const rawError = v2vResult.error || v2vResult.output?.substring(0, 500) || ""
        const fullOutput = v2vResult.output || ""
        // Source-VM errors virt-v2v cannot work around: the package database is
        // corrupted (typically because the guest filesystem is mounted read-only
        // or crashed mid-install). virt-v2v needs dpkg/rpm to inject virtio
        // drivers and update initramfs, so it fails hard. No retry possible on
        // our side: the user has to repair the source guest first.
        const hasDpkgCorruption = /dpkg:\s+unrecoverable fatal error/i.test(fullOutput)
        const hasRpmCorruption = /rpm:\s+error:\s+rpmdb|error:\s+rpmdbNextIterator/i.test(fullOutput)
        const lowSpace = lowGuestSpaceCause(fullOutput)
        let hint = ""
        if (lowSpace) {
          hint = `\n\nHint: ${lowSpace}. ${LOW_GUEST_SPACE_ADVICE}`
        } else if (hasDpkgCorruption || hasRpmCorruption) {
          hint = "\n\nHint: the source VM's package database appears corrupted (often caused by a read-only root filesystem or a crash during a package install). Boot the VM at the source, repair the dpkg/rpm state (e.g. fsck the root FS, fix any truncated files under /var/lib/dpkg/info/, or run 'rpm --rebuilddb'), then retry the migration."
        } else if (isNtfsError) {
          // Two distinct root causes, with distinct fixes. Tell the user both
          // and let them pick based on whether they used Live or Offline.
          hint = "\n\nHint: Windows NTFS was captured with the 'dirty' flag set (\"not cleanly unmounted\" / \"Fast Restart\" / \"Windows Hibernation\"). virt-v2v needs to mount the filesystem read-write to inject virtio drivers, and libguestfs refuses a dirty NTFS by design to avoid data corruption. Two root causes and fixes:\n" +
            "  • OFFLINE migration: Windows was shut down with Fast Startup enabled (default on Windows 10/11/Server 2022+), which is really a hybrid hibernation. Inside the guest run `powercfg /h off` then `shutdown /s /f /t 0` for a full cold shutdown, then retry.\n" +
            "  • LIVE migration: VSS quiesce did not actually run in the guest (VMware Tools absent, stopped, or VSS writers broken), so the snapshot is crash-consistent with Windows mid-write. Install / repair VMware Tools in the guest (Tools must be in the guestToolsRunning state) and retry, or fall back to Offline with the clean shutdown above."
        } else if (multiBootHint) {
          // Guest inspection found several plausible systems and the automatic
          // selection refused to guess. The hint lists the exact values to use.
          hint = multiBootHint
        } else if (/Enter a number between 1 and \d+/.test(fullOutput)) {
          // virt-v2v asked again even though we pinned a root (or retried with
          // one): the pinned value does not match any inspected root.
          hint = "\n\nHint: virt-v2v stopped to ask which root filesystem to convert, which means " +
            "the root filesystem it was given does not match any root found by guest inspection. " +
            "Use one of the values listed just above the question in this log, exactly as printed, " +
            "in the \"Root filesystem (advanced)\" field of the migration dialog."
        }
        // No operating system found (#1602): say why when virt-v2v read disks
        // that are on the node, read-only and only now that it has failed.
        if (!hint && isInspectionFailure(fullOutput)) {
          const localDisks = nfcDownloadedDisks.length > 0
            ? nfcDownloadedDisks
            : (config.sourceType === "hyperv" || config.sourceType === "nutanix") ? config.diskPaths ?? [] : []
          const diagnosis = localDisks.length > 0
            ? await runInspectionProbe(cmd => executeSSH(config.targetConnectionId, nodeIp, cmd, undefined, { op: 'migration.v2v' }), tempDir, localDisks)
            : null
          if (diagnosis) {
            await appendLog(jobId, diagnosis, "warn")
            hint = `\n\nHint: ${diagnosis}`
          } else if (localDisks.length === 0) {
            hint = "\n\nHint: guest inspection found no operating system on the disks virt-v2v read from the source, and ProxCenter only examines disks copied to the node. A warm migration with guest conversion, or its migration test, says why without touching the source."
          }
        }
        throw new Error(`virt-v2v failed: ${rawError}${hint}`)
      }
      await appendLog(jobId, "virt-v2v conversion completed", "success")

      // Cleanup the NFC-downloaded source VMDKs now that virt-v2v has produced
      // its converted outputs (named <basename>-sda, -sdb, ... under outputDir).
      // Leaving them around would cause Phase 6 ("Listing converted disk files")
      // to pick them up and attach them as extra disks on the Proxmox VM (seen
      // in real migrations as a duplicate scsi1 alongside the correct scsi0).
      // We also free the temp-storage space here, not in the finally block, so
      // subsequent phases have room to breathe if Proxmox storage is the same
      // mount as the temp output dir.
      if (nfcDownloadedDisks.length > 0) {
        for (const p of nfcDownloadedDisks) {
          await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(p)}`, undefined, { op: 'migration.v2v' }).catch(() => {})
        }
        await appendLog(jobId, `Cleaned up ${nfcDownloadedDisks.length} NFC source VMDK(s) from ${tempDir}`, "info")
        // Clear the array so the finally-block doesn't try to rm them again.
        nfcDownloadedDisks = []
      }
      // Same treatment for our synthesized input XML in multi-disk mode: Phase 5
      // does `cat ${outputDir}/*.xml` and would concat our input XML with the
      // output domain XML that virt-v2v wrote — leading to a duplicated disk list
      // and garbled VM metadata. Remove the input XML now that virt-v2v no longer
      // needs it.
      if (libvirtXmlPath) {
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(libvirtXmlPath)}`, undefined, { op: 'migration.v2v' }).catch(() => {})
      }

      if (isCancelled(jobId)) throw new Error("Migration cancelled")

      // ── PHASE 4.5: Inject virtio-win-guest-tools for Windows VMs ──
      // Detect Windows from virt-v2v output (looks for "Windows" in inspection output)
      isWindowsVm = !!v2vResult.output && /windows/i.test(v2vResult.output)
      const convertedFormat = v2vOutputFormat(directWriteDir)

      if (isWindowsVm) {
        await appendLog(jobId, "Windows VM detected, checking for guest tools injection...")

        // Find the converted disk (the main -sda file)
        const findDiskResult = await executeSSH(config.targetConnectionId, nodeIp,
          `find ${shellEscape(outputDir)} -name "*-sda" -type f | head -1`, undefined, { op: 'migration.v2v' })
        const convertedDisk = findDiskResult.output?.trim()

        if (convertedDisk) {
          // Check virt-customize + virtio-win ISO availability
          const toolsCheck = await executeSSH(config.targetConnectionId, nodeIp,
            `which virt-customize && test -f /usr/share/virtio-win/virtio-win.iso && echo ok`, undefined, { op: 'migration.v2v' })

          if (toolsCheck.success && toolsCheck.output?.trim().endsWith("ok")) {
            await appendLog(jobId, "Injecting virtio-win-guest-tools.exe for firstboot installation...")

            // Mount ISO, extract guest tools, inject with virt-customize
            const mountDir = `${tempBase}/virtio-mount-${jobId}`
            const injectCmd = [
              `mkdir -p ${shellEscape(mountDir)}`,
              `mount -o loop,ro /usr/share/virtio-win/virtio-win.iso ${shellEscape(mountDir)}`,
              // Check if guest tools exe exists on the ISO
              `test -f ${shellEscape(mountDir)}/virtio-win-guest-tools.exe`,
              // Inject the exe into the disk and schedule silent install at firstboot
              `virt-customize --format ${convertedFormat} -a ${shellEscape(convertedDisk)}` +
                ` --copy-in ${shellEscape(mountDir)}/virtio-win-guest-tools.exe:/Windows/Temp/` +
                String.raw` --firstboot-command 'C:\Windows\Temp\virtio-win-guest-tools.exe /S /v"/qn REBOOT=ReallySuppress"'`,
              `umount ${shellEscape(mountDir)}`,
              `rmdir ${shellEscape(mountDir)}`,
            ].join(" && ")

            const injectResult = await executeSSH(config.targetConnectionId, nodeIp, injectCmd, undefined, { op: 'migration.v2v' })
            if (injectResult.success) {
              await appendLog(jobId, "Guest tools injected (will install silently on first boot)", "success")
            } else {
              // Non-blocking: clean up mount and continue
              await executeSSH(config.targetConnectionId, nodeIp, `umount ${shellEscape(mountDir)} 2>/dev/null; rmdir ${shellEscape(mountDir)} 2>/dev/null`, undefined, { op: 'migration.v2v' }).catch(() => {})
              await appendLog(jobId, `Guest tools injection failed (non-blocking): ${injectResult.error || injectResult.output?.substring(0, 200)}`, "warn")
            }
          } else {
            await appendLog(jobId, "virt-customize or virtio-win ISO not available, skipping guest tools injection", "warn")
          }
        }

        // Windows Server keeps the data disks offline on their new controller,
        // and virt-v2v's own first-boot script misses vioscsi disks
        // (windows-online-disks.ts). The script's files stay out of outputDir:
        // Phase 6 attaches whatever it finds there.
        const listed = await executeSSH(config.targetConnectionId, nodeIp,
          `find ${shellEscape(outputDir)} -maxdepth 1 -type f -name "*-sd*" | sort`, undefined, { op: 'migration.v2v' })
        const converted = (listed.output || "").split("\n").map(f => f.trim()).filter(Boolean)
        const bootDisk = converted.find(f => f.endsWith("-sda"))
        if (bootDisk && converted.length > 1) {
          const ps1 = `${tempBase}/online-disks-${jobId}.ps1`
          const log = `${tempBase}/online-disks-${jobId}.log`
          const r = await executeSSH(config.targetConnectionId, nodeIp,
            `${windowsOnlineDisksCommand({ disk: shellEscape(bootDisk), disks: converted.length, localPath: shellEscape(ps1), logPath: shellEscape(log), format: convertedFormat })}\n`
              + `RC=$?; tail -n 3 ${shellEscape(log)}; rm -f ${shellEscape(ps1)} ${shellEscape(log)}; exit $RC`,
            V2V_CUSTOMIZE_TIMEOUT_MS, { op: 'migration.v2v' })
          if (r.success) await appendLog(jobId, windowsOnlineDisksScheduled(converted.length - 1), "success")
          else await appendLog(jobId, windowsOnlineDisksFailed((r.output || r.error || "").replaceAll(/\s+/g, " ").trim().substring(0, 200)), "warn")
        }
      }
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 5: Configure VM from XML ──
    await updateJob(jobId, "configuring")
    // Guest conversion off (#1575): there is no virt-v2v XML, the vCenter
    // inspection describes the VM and the source merge below completes it.
    const unconvertedConfig = !convertGuest && sourceVmwareConfig ? unconvertedVmConfig(config.sourceVmName, sourceVmwareConfig) : null
    await appendLog(jobId, unconvertedConfig ? "Taking the VM configuration from the vCenter source..." : "Reading virt-v2v output XML for VM configuration...")

    let vmConfig: V2vVmConfig | null = unconvertedConfig

    const xmlResult = unconvertedConfig ? null : await executeSSH(
      config.targetConnectionId, nodeIp,
      `cat ${shellEscape(outputDir)}/*.xml 2>/dev/null`, undefined, { op: 'migration.v2v' }
    )

    if (xmlResult?.success && xmlResult.output?.trim() && xmlResult.output.includes("<domain")) {
      try {
        vmConfig = parseV2vXml(xmlResult.output)
        await appendLog(jobId,
          `Parsed VM config: ${vmConfig.name}, ${vmConfig.memory}MB RAM, ${vmConfig.cores} cores, ` +
          `firmware=${vmConfig.firmware}, ${vmConfig.disks.length} disk(s), ${vmConfig.nics.length} NIC(s)`,
          "success"
        )
      } catch (parseErr: any) {
        await appendLog(jobId, `Failed to parse XML: ${parseErr.message}. Using fallback config.`, "warn")
      }
    } else if (xmlResult) {
      await appendLog(jobId, "No XML output found from virt-v2v. Using fallback config.", "warn")
    }

    // Windows EFI boot fallback fix. Proxmox creates a fresh efidisk0 (NVRAM)
    // on VM creation so the Windows Boot Manager entry from the source VM is
    // lost. UEFI firmware then scans attached disks for the standardised
    // fallback path /EFI/Boot/BOOTX64.EFI — which Windows does NOT install by
    // default (it ships its bootloader at /EFI/Microsoft/Boot/bootmgfw.efi).
    // Result: the VM boots straight to PXE. Fix: mount the ESP on each
    // converted disk and copy bootmgfw.efi to the fallback location. This is
    // the same workaround most commercial migration tools apply.
    // Guest conversion off (#1575): nothing is written into the guest, this
    // fix included. Windows Setup normally installs the fallback loader too.
    if (!convertGuest && vmConfig?.firmware === "efi" && vmConfig.ostype.startsWith("win")) {
      await appendLog(jobId, String.raw`UEFI Windows guest imported unchanged: no boot loader is copied. If the VM does not find one at first boot, pick \EFI\Microsoft\Boot\bootmgfw.efi once in the firmware (Boot Maintenance Manager > Boot From File).`, "info")
    } else if (vmConfig && vmConfig.firmware === "efi" && vmConfig.ostype.startsWith("win")) {
      await appendLog(jobId, "Windows UEFI guest detected: applying EFI boot fallback fix on converted disks...")
      // Check guestfish availability once upfront; skip quietly if unavailable
      // (virt-customize is pulled in by virt-v2v's deps but guestfish may be
      // packaged separately in some distros). Worst case the user sees PXE at
      // boot and we documented the manual UEFI Shell workaround.
      const gfCheck = await executeSSH(
        config.targetConnectionId,
        nodeIp,
        "which guestfish >/dev/null 2>&1 && which virt-filesystems >/dev/null 2>&1 && echo ok || echo missing", undefined, { op: 'migration.v2v' },
      )
      if (gfCheck.output?.trim() !== "ok") {
        await appendLog(
          jobId,
          "guestfish / virt-filesystems not found on target node, skipping EFI boot fallback. " +
          "Install libguestfs-tools to enable automatic fix; otherwise the Windows VM will need a one-time " +
          "manual boot-from-file via UEFI Shell after migration.",
          "warn",
        )
      } else {
        // Shell script on the PVE node: iterate converted disks, for each
        // iterate its partitions, find the one carrying Windows Boot Manager,
        // copy bootmgfw.efi to the fallback path. Stops on first match per
        // disk. Uses || true on inner checks so a missing partition doesn't
        // abort the outer loop.
        const fixScript = [
          "set -u",
          `OUTPUT_DIR=${shellEscape(outputDir)}`,
          `FORMAT=${v2vOutputFormat(directWriteDir)}`,
          'FIXED=""',
          'for DISK in "$OUTPUT_DIR"/*-sda "$OUTPUT_DIR"/*-sdb "$OUTPUT_DIR"/*-sdc "$OUTPUT_DIR"/*-sdd; do',
          '  [ -f "$DISK" ] || continue',
          '  # Parse partition list; virt-filesystems returns /dev/sda1 etc. line-separated',
          '  for PART in $(virt-filesystems --format="$FORMAT" -a "$DISK" --partitions 2>/dev/null); do',
          '    HAS_BOOT=$(guestfish --ro --format="$FORMAT" -a "$DISK" -m "$PART" -- ls /EFI/Microsoft/Boot 2>/dev/null | grep -i "^bootmgfw.efi$" || true)',
          '    if [ -n "$HAS_BOOT" ]; then',
          '      guestfish --rw --format="$FORMAT" -a "$DISK" -m "$PART" <<GFEOF || { echo "GUESTFISH_COPY_FAILED:$DISK:$PART"; continue; }',
          '-mkdir-p /EFI/Boot',
          'cp /EFI/Microsoft/Boot/bootmgfw.efi /EFI/Boot/BOOTX64.EFI',
          'GFEOF',
          '      echo "EFI_FALLBACK_FIXED:$DISK:$PART"',
          '      FIXED="$DISK"',
          '      break',
          '    fi',
          '  done',
          '  [ -n "$FIXED" ] && break',
          'done',
          '[ -z "$FIXED" ] && echo "NO_ESP_FOUND"',
        ].join("\n")

        const fixResult = await executeSSH(
          config.targetConnectionId,
          nodeIp,
          `bash -c ${shellEscape(fixScript)}`,
          // guestfish spin-up + copy is fast but can take up to ~30s per
          // partition checked on slow storage; give it 3 min headroom.
          180_000, { op: 'migration.v2v' },
        )
        const fixOut = (fixResult.output || "").trim()
        if (fixOut.includes("EFI_FALLBACK_FIXED:")) {
          const match = /EFI_FALLBACK_FIXED:([^:]+):(.+)/.exec(fixOut)
          await appendLog(
            jobId,
            `EFI fallback fix applied: bootmgfw.efi copied to \\EFI\\Boot\\BOOTX64.EFI on ${match?.[2] || "ESP partition"}`,
            "success",
          )
        } else if (fixOut.includes("NO_ESP_FOUND")) {
          await appendLog(
            jobId,
            "EFI boot fallback fix: no ESP with /EFI/Microsoft/Boot/bootmgfw.efi found on any converted disk. " +
            "Windows may still boot if virt-v2v preserved NVRAM metadata; if the VM boots to PXE, the user " +
            "can do a one-time boot via UEFI Shell (Boot Maintenance Manager > Boot From File).",
            "warn",
          )
        } else {
          await appendLog(
            jobId,
            `EFI boot fallback fix: inconclusive. Output: ${fixOut.slice(0, 500)}`,
            "warn",
          )
        }
      }
    }

    // Build PVE creation params
    let createParams: Record<string, any>
    const overrides = { hardware: config.hardware, nics: config.nics, networkMap: config.networkMap, macPolicy: config.macPolicy }

    if (vmConfig) {
      // Override name from source VM (virt-v2v may use disk filename as name in -i disk mode)
      vmConfig.name = toPveVmName(config.sourceVmName, vmConfig.name)

      // NFC transport path (vSAN): virt-v2v -i disk doesn't see the source VMX/OVF
      // so its generated XML carries placeholder defaults (1 vCPU, 1 GB RAM, no NICs).
      // We have the real values from the SOAP inspection done in Phase 2.7 — merge
      // them in so the Proxmox VM matches the source. Without this, every vSAN
      // migration would land on PVE with wrong sizing and require manual fixup.
      if (sourceVmwareConfig) {
        // Proxmox counts cores PER SOCKET (vCPUs = cores x sockets), vSphere's
        // numCPU is the total: copying numCPU next to the socket count doubled
        // a 2-socket VM's vCPUs (lab 15/12, #1575). Same rule as configMapper.
        const realCpu = sourceVmwareConfig.numCoresPerSocket || sourceVmwareConfig.numCPU || vmConfig.cores
        const realSockets = sourceVmwareConfig.sockets || vmConfig.sockets
        const realMemMB = sourceVmwareConfig.memoryMB || vmConfig.memory
        const realFirmware: 'bios' | 'efi' = sourceVmwareConfig.firmware === "efi" ? "efi" : "bios"
        // Map VMware's guestOS / guestId strings to a Proxmox ostype. parseV2vXml
        // sometimes returns "l26" for Windows guests when the virt-v2v output XML
        // lacks obvious "windows" substrings (happens for some vmx/ova inputs).
        // Falling back to SOAP's human-readable guestFullName ("Microsoft Windows
        // Server 2019 (64-bit)") or VMware's guestId ("windows9srv_64Guest") is
        // much more reliable. Without this, ostype=l26 can surprise downstream
        // logic (EFI boot fallback fix gate, Windows-specific disk bus choice,
        // etc.) even when virt-v2v itself injected the right VirtIO drivers.
        const guestText = ((sourceVmwareConfig.guestOS || "") + " " + (sourceVmwareConfig.guestId || "")).toLowerCase()
        let realOstype: string = vmConfig.ostype
        if (/win(dows)?\s*(11|server\s*202[25])|win.?11|winserver20[2][25]|windows11srv/.test(guestText)) realOstype = 'win11'
        else if (/win(dows)?\s*(10|server\s*20(16|19))|win.?10|winserver201[69]|windows9srv|windows10srv|win2k1[69]/.test(guestText)) realOstype = 'win10'
        else if (/win(dows)?\s*8|win.?8/.test(guestText)) realOstype = 'win8'
        else if (/win(dows)?\s*7|win.?7/.test(guestText)) realOstype = 'win7'
        else if (/windows/.test(guestText)) realOstype = 'win10'

        await appendLog(
          jobId,
          `Overriding ${convertGuest ? "virt-v2v defaults" : "the defaults"} with vCenter source values: ` +
          `cores ${vmConfig.cores}->${realCpu}, sockets ${vmConfig.sockets}->${realSockets}, ` +
          `memory ${vmConfig.memory}MB->${realMemMB}MB, firmware ${vmConfig.firmware}->${realFirmware}, ` +
          `ostype ${vmConfig.ostype}->${realOstype}, ` +
          `NICs ${vmConfig.nics.length}->${sourceVmwareConfig.nics.length}`,
          "info",
        )
        vmConfig.cores = realCpu
        vmConfig.sockets = realSockets
        vmConfig.memory = realMemMB
        vmConfig.firmware = realFirmware
        vmConfig.ostype = realOstype
        // virt-v2v never emits the vTPM in its domain XML; vCenter knows (roadmap#1).
        vmConfig.hasVtpm = sourceVmwareConfig.hasVtpm === true

        // NIC mapping: preserve MAC addresses for guest network continuity (DHCP
        // reservations, license activations tied to MAC, etc.). We map each source
        // NIC to a virtio device on the chosen Proxmox bridge; complex bridge-to-
        // network mapping is a future improvement (would need vSphere network ->
        // PVE bridge configuration in the connection).
        // Guest conversion off (#1575): no VirtIO driver was installed, so a
        // Windows guest gets the e1000 its in-box driver handles.
        const nicModel = convertGuest ? "virtio" : unconvertedNicModel(sourceVmwareConfig)
        if (sourceVmwareConfig.nics.length > 0) {
          vmConfig.nics = sourceVmwareConfig.nics.map(n => ({
            model: nicModel,
            mac: n.macAddress || undefined,
            network: n.network || undefined,
          }))
        }
      } else if (sourceSizing) {
        await appendLog(jobId, applySourceSizing(vmConfig, sourceSizing), "info")
      }

      // The operator's review-step choices (#317) are applied last, on top of
      // the source values merged above: cores, sockets and memory win over the
      // vCenter sizing, and each NIC lands on its own bridge, tag and model.
      createParams = buildPveCreateParams(vmConfig, targetVmid, config.networkBridge, config.vlanTag, config.cpuType, overrides)
    } else {
      // Fallback config
      const fallbackNic = resolveNicTarget(0, overrides.nics, { bridge: config.networkBridge, vlanTag: config.vlanTag })
      createParams = applyHardwareOverrides({
        vmid: targetVmid,
        name: toPveVmName(config.sourceVmName),
        ostype: "l26",
        cores: 2,
        sockets: 1,
        memory: 2048,
        cpu: config.cpuType || MIGRATION_CPU_TYPE_DEFAULT,
        scsihw: "virtio-scsi-single",
        bios: "seabios",
        machine: "q35",
        boot: "order=scsi0",
        agent: "enabled=0",
        net0: buildNetValue(fallbackNic.model ?? "virtio", fallbackNic.bridge, targetNicMac(undefined, fallbackNic), fallbackNic.vlanTag),
      }, overrides.hardware)
    }
    const overridesLine = describeOverrides(overrides)
    if (overridesLine) await appendLog(jobId, overridesLine)

    await appendLog(jobId, `Creating VM ${targetVmid}: ${createParams.name} (${createParams.ostype}, ${createParams.bios})...`)

    // EFI VMs need an EFI varstore disk allocated at create time. We compute
    // this once here so both the create body builder AND Phase 6's disk
    // numbering (line below this block) can read it. Bug-trap: when this was
    // declared inside buildCreateBody() the Phase 6 reference at
    // `let nextDiskNum = isEfi ? 1 : 0` blew up with "isEfi is not defined".
    const isEfi = vmConfig?.firmware === "efi" || createParams.bios === "ovmf"

    const buildCreateBody = (vmid: number) => {
      const body = new URLSearchParams()
      for (const [key, value] of Object.entries({ ...createParams, vmid })) {
        body.set(key, String(value))
      }
      body.set("serial0", "socket")
      if (isEfi) {
        // pre-enrolled-keys=1 mirrors the Proxmox GUI default for UEFI
        // VMs: OVMF ships with the standard Microsoft Secure Boot keys
        // so Windows (and signed Linux shim bootloaders) pass Secure
        // Boot verification after migration. Using =0 caused silent
        // boot failures when the source VM had Secure Boot enabled. The
        // review step can turn the keys off (#1000), for a guest whose shim
        // the current revocation list rejects.
        body.set("efidisk0", efiDiskValue(config.targetStorage, config.hardware?.efiPreEnrolledKeys))
      }
      // Empty TPM 2.0 state for a source with a vTPM (roadmap#1). It also takes
      // a vm-<vmid>-disk-N number, which nextFreeDiskName reads from the config.
      if (vmConfig?.hasVtpm) {
        body.set("tpmstate0", tpmstate0Param(config.targetStorage))
      }
      return body
    }

    // Race-tolerant create loop: PVE's /cluster/nextid is NOT atomic — concurrent
    // bulk migrations can both grab the same id, then the second create fails
    // with "VM <id> already exists on node ...". With BULK_MIG_CONCURRENCY=1
    // (sequential) this can't happen, but we keep the loop so future concurrent
    // bumps don't reintroduce the bug. Try up to 5 times: on conflict, ask PVE
    // for a fresh id and retry. Any other PVE error is fatal.
    //
    // Exception: when the user explicitly picked targetVmid via the dialog,
    // we must NOT silently retry with a different id — fail fast on conflict
    // so the user can pick another vmid or free the conflicting one.
    const userPickedVmid = config.targetVmid !== undefined
    const MAX_VMID_RETRIES = userPickedVmid ? 1 : 5
    let createdVmid = targetVmid
    for (let attempt = 0; attempt < MAX_VMID_RETRIES; attempt++) {
      try {
        const createResult = await pveFetch<any>(
          pveConn,
          `/nodes/${encodeURIComponent(config.targetNode)}/qemu`,
          { method: "POST", body: buildCreateBody(createdVmid) },
        )
        // Claim the id for the cleanup paths BEFORE waiting on the task: PVE has
        // accepted the create, so a config may already exist. Waiting first would
        // leave a failed task's half-created VM behind (and, on the second turn of
        // this loop, would point the cleanup at the previous id).
        targetVmid = createdVmid
        vmCreated = true
        if (createResult) {
          await waitForPveTask(pveConn, config.targetNode, String(createResult))
        }
        await updateJob(jobId, "creating_vm", { targetVmid })
        await appendLog(jobId, `VM ${targetVmid} created on ${config.targetNode}`, "success")
        if (vmConfig?.hasVtpm) await appendLog(jobId, vtpmCreatedLine(config.targetStorage), "info")
        break
      } catch (err: any) {
        const errMsg = err?.message || String(err)
        const isConflict = /already exists on node/i.test(errMsg) || /VM \d+ already exists/i.test(errMsg)
        if (!isConflict || attempt === MAX_VMID_RETRIES - 1) {
          throw err
        }
        // Jobs of this server never share an id (reserveTargetVmid): the VM was
        // made outside ProxCenter meanwhile.
        const freshId = await reserveTargetVmid(pveConn, config.targetConnectionId, jobId)
        await appendLog(
          jobId,
          `VMID ${createdVmid} was created on the cluster meanwhile, using ${freshId}`,
          "info",
        )
        createdVmid = freshId
      }
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 6: Import disks ──
    await appendLog(jobId, convertGuest ? "Listing converted disk files..." : "Listing the disk files to import...")

    // Grep excludes:
    //   - .xml   : virt-v2v's libvirt domain descriptor (parsed separately above)
    //   - .vmdk  : NFC-downloaded source VMDKs that the previous step should have
    //              cleaned up already; belt-and-braces so a leftover source file
    //              can't be wrongly attached to the PVE VM as an extra disk.
    //   - .nfcraw: the same downloads, decoded to raw (discussion 1657).
    //   - .ctrl* : stray control files from NFC download (.pid, .exit, .err, .curlcfg);
    //              same defensive reason, the helper removes them on both paths.
    const lsResult = await executeSSH(
      config.targetConnectionId, nodeIp,
      String.raw`ls -1 ${shellEscape(outputDir)} | grep -vE '\.(xml|vmdk|nfcraw|pid|exit|err|curlcfg)$' | sort`, undefined, { op: 'migration.v2v' }
    )

    const diskFiles = (lsResult.output || "")
      .split("\n")
      .map(f => f.trim())
      .filter(f => f.length > 0)

    if (diskFiles.length === 0) {
      throw new Error("virt-v2v produced no disk files. Check virt-v2v output for errors.")
    }

    await appendLog(jobId, `Found ${diskFiles.length} disk file(s): ${diskFiles.join(", ")}`)

    // The default storage's type and path were resolved once in Phase 1 (#292)
    // and the other storages of the per-disk choices when the plan was read
    // (#317, lot 2): each disk's own entry picks its import strategy here and
    // locates the images/<vmid> directory the adoption renames into.

    // Track the highest disk number used (EFI VMs may have disk-0 for efidisk0).
    // Only the block branch still consumes it; the file-based branch gets its
    // index from importOrAdoptFileVolume via nextFreeDiskName.
    let nextDiskNum = isEfi ? 1 : 0

    // Block volumes created by THIS migration, for the optional post-migration
    // qcow2 conversion (#595). Unlike the other pipelines, v2v has no cleanup
    // registry, so this list exists only to tell the conversion which attached
    // disks are ours — it must never convert a disk an operator attached.
    const blockVolumes: AllocatedVolume[] = []

    // File-based volumes created by THIS migration (adopted or imported), so two
    // disks never claim the same vm-<vmid>-disk-<N> name (#292). Deliberately NOT
    // pushed into blockVolumes: that list drives the optional post-migration
    // qcow2 conversion (#595) and the failure cleanup, and these volumes are
    // already qcow2 and already the VM's disks.
    const adoptedVolumes: AllocatedVolume[] = []

    // Post-copy integrity check (roadmap#1). virt-v2v rewrote the guest, so the
    // source bytes cannot be compared: what IS verified is the copy from the
    // converted image to the final volume (block targets), the qcow2 structure
    // (`qemu-img check`) and the virtual size against the vCenter capacity.
    const integrity = await resolveIntegritySettings(config.targetConnectionId)
    const fault = faultInjectionFromEnv()

    // Which output file goes where (#317, lot 2): output file i is source disk
    // i, imported onto its own storage or left out; the source capacities feed
    // the integrity check as before, when the two lists line up. With per-disk
    // choices and a list that does not line up this throws before anything is
    // imported, and the failure cleanup destroys the shell VM as usual.
    const importPlan = planV2vImports(diskFiles, sourceDisks, config.disks, config.targetStorage)
    for (const left of importPlan.excluded) {
      await appendLog(jobId, `[Disk ${left.sourceIndex + 1}/${diskFiles.length}] Excluded in the migration options: ${left.file} is not imported`)
    }

    // When virt-v2v can't inject virtio-scsi (`--block-driver` missing), it falls
    // back to virtio-blk (viostor.sys) as the boot-critical driver on Windows.
    // Attaching on scsi0 in that case yields INACCESSIBLE_BOOT_DEVICE (0x7B) at
    // first boot because vioscsi.sys isn't registered as critical. Attach on
    // virtio0 instead so the injected viostor matches the bus.
    const useVirtioBlk = isWindowsVm && !supportsBlockDriver
    // For Windows guests (any firmware), route the boot disk through SATA. Even when
    // --block-driver is available, virt-v2v's viostor registry injection is fragile on
    // modern Windows (Fast Startup residue, pending updates, tiered registry
    // transactions) and can cause INACCESSIBLE_BOOT_DEVICE at first boot. Windows has
    // AHCI built-in since Vista/Server 2008, so the boot disk on sata0 always loads.
    // The firstboot `virtio-win-guest-tools.exe` we inject will then install the full
    // VirtIO driver stack in the running OS; the admin can optionally switch the disk
    // bus to virtio-scsi afterwards for better perf. Data disks (i > 0) stay on SCSI
    // because by then Windows is running and viostor/vioscsi loads normally.
    //
    // If useVirtioBlk is already true (no --block-driver support) we keep that path —
    // virtio0 with the injected viostor is the safer choice virt-v2v already planned.
    const useWinSataBoot = isWindowsVm && !useVirtioBlk
    const bus = { winSataBoot: useWinSataBoot, virtioBlk: useVirtioBlk }

    // Drive options of one imported disk (ui#1331): the operator's choice for
    // that disk, else the job profile, else discard on a thin storage and
    // iothread where the bus supports it.
    const diskDriveOpts = (disk: { options?: MigrationDiskOptions }, slot: string, storageType: string): string => diskDriveOptions({
      slot, storageType, scsihw: createParams.scsihw, profile: config.diskOptions, disk: disk.options,
    })

    for (const disk of importPlan.imports) {
      const diskFile = disk.file
      const diskPath = `${outputDir}/${diskFile}`
      const diskLabel = `Disk ${disk.sourceIndex + 1}`
      const diskTag = `[${diskLabel}/${diskFiles.length}]`
      // Boot disk of a Windows guest → sata0 (see useWinSataBoot rationale above).
      // Data disks shift down to scsi0, scsi1... since the boot disk no longer
      // occupies scsi0. The slot counts the imported disks, so an excluded disk
      // leaves no gap on the bus (#317, lot 2).
      const diskSlot = v2vDiskSlot(disk.slotIndex, bus)
      // The disk's own storage (#317, lot 2): the default one was resolved in
      // Phase 1, the others when the per-disk choices were read.
      const target = await storageInfo(disk.storage)

      // "Adding", not "importing": on a file-based target the disk is usually
      // adopted by rename and nothing is copied at all (#292).
      await appendLog(jobId, `${diskTag} Adding ${diskFile} to storage "${disk.storage}"...`)
      await updateJob(jobId, "transferring", {
        currentStep: `importing_disk_${disk.slotIndex + 1}`,
        progress: Math.round(70 + (disk.slotIndex / importPlan.imports.length) * 25),
      })

      if (target.isFileBased) {
        // File-based storage (#292): the converted image usually already sits in
        // the staging directory ON this storage, as qcow2. importOrAdoptFileVolume
        // renames it into images/<vmid>/ (O(1), no second full-disk copy) and
        // falls back to a converting `qm disk import` whenever the rename is
        // unsafe: temp dir on another filesystem, raw image (no direct-write
        // mode), destination name taken. Either way the source file is consumed
        // by the helper, so no rm here.
        // Adopt the converted image by rename when it already sits on the target
        // storage (direct-write mode), import it otherwise, then attach it. The
        // shared helper owns the guard rails and the attach. sourceFormat marks
        // the file raw unless we asked virt-v2v for qcow2, so a raw image is
        // converted by the import fallback rather than misnamed.
        // Only a disk bound for the staging storage already holds its future
        // volume (#317, lot 2); one bound for another file-based storage is
        // copied there by the converting `qm disk import`, which validates it.
        // The helper's same-filesystem check makes that call on the node.
        const stagedFormat = v2vOutputFormat(directWriteDir)
        const stagedOnTarget = directWriteDir !== null && disk.storage === config.targetStorage
        if (stagedOnTarget) {
          // The qcow2 virt-v2v wrote IS the future volume (adopted by rename):
          // check its structure and size now, before it is attached.
          await verifyDiskIntegrity({
            connectionId: config.targetConnectionId, nodeIp, diskIndex: disk.sourceIndex, diskLabel,
            capacityBytes: disk.capacityBytes ?? 0, source: null, target: { kind: "image", path: diskPath, format: "qcow2" },
            checkImage: { path: diskPath, format: "qcow2" }, expectedVirtualSize: disk.capacityBytes,
            settings: integrity, fault, log: (m, l) => appendLog(jobId, m, l),
          })
        } else {
          await appendLog(jobId, `Integrity check, ${diskLabel}: the ${stagedFormat} staging image is converted again by qm disk import, which validates it; no region check is possible on this path`)
        }
        const { volumeId: diskVolume } = await adoptImportAndAttachFileVolume({
          pveConn,
          targetNode: config.targetNode,
          connectionId: config.targetConnectionId,
          nodeIp,
          sourcePath: diskPath,
          targetStorage: disk.storage,
          imagesDir: `${target.path}/images/${targetVmid}`,
          targetVmid: targetVmid!,
          format: "qcow2",
          sourceFormat: stagedFormat,
          sizeBytes: disk.capacityBytes,
          slot: diskSlot,
          driveOpts: diskDriveOpts(disk, diskSlot, target.type),
          diskLabel,
          taken: adoptedVolumes,
          onLog: (m, level) => appendLog(jobId, m, level),
        })
        adoptedVolumes.push({ volumeId: diskVolume, devicePath: "" })
      } else {
        // Block storage: stat size -> pvesm alloc -> pvesm path -> qemu-img convert
        const statResult = await executeSSH(
          config.targetConnectionId, nodeIp,
          `stat -c %s ${shellEscape(diskPath)}`, undefined, { op: 'migration.v2v' }
        )
        if (!statResult.success || !statResult.output?.trim()) {
          throw new Error(`Failed to get file size for ${diskFile}: ${statResult.error}`)
        }
        const sizeBytes = Number.parseInt(statResult.output.trim(), 10)
        if (Number.isNaN(sizeBytes) || sizeBytes <= 0) {
          throw new Error(`Invalid file size for ${diskFile}: ${statResult.output}`)
        }
        const sizeKB = Math.ceil(sizeBytes / 1024)

        // Next free disk number. efidisk/tpmstate also consume vm-<vmid>-disk-N
        // slots — miss them and we collide on "dataset already exists" when PVE
        // auto-allocates the efidisk as disk-0 on OVMF VMs.
        const vmConf = await pveFetch<Record<string, any>>(
          pveConn,
          `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/config`
        )
        const volName = nextFreeDiskName(vmConf, [...blockVolumes, ...adoptedVolumes], targetVmid)

        // See allocateAndMapBlockVolume: raw allocation (so PVE never formats the
        // target as qcow2), Ceph mapping, and device-path validation (#587).
        const vol = await allocateAndMapBlockVolume({
          connectionId: config.targetConnectionId, nodeIp,
          targetStorage: disk.storage, targetVmid, volName, sizeKB,
        })
        blockVolumes.push(vol)
        const volumeId = vol.volumeId
        const devicePath = vol.devicePath
        const rbdMapped = vol.rbdMapped

        // Stream data to block device. We use `qemu-img convert` instead of
        // `pv | dd` for two reasons:
        //
        // 1. Sparse-aware reads: virt-v2v's raw output is a sparse file where
        //    unallocated guest blocks read as zero. A plain `dd` copies every
        //    byte including those zeros, so a 30 GB disk with 9 GB of actual
        //    data still takes 30 GB of write time. `qemu-img convert -S 4K`
        //    skips zero-runs ≥ 4 KB, shrinking the cutover phase from
        //    ~5 min to ~1 min on typical Windows migrations.
        //
        // 2. Unified behaviour across storage types: qemu-img writes correctly
        //    to zvol, rbd, LVM, and file-based targets.
        //
        // -f is the format the conversion was asked for, never guessed: the
        // content of a raw image belongs to the guest.
        //
        // `-n` keeps the target as-is (PVE already allocated the zvol/rbd/file
        // via pvesm alloc above) instead of recreating it. `-p` emits text
        // progress on stderr for diagnostic output. -O raw is correct for every
        // PVE block target: zvol, rbd-mapped, LVM, even qcow2 file targets
        // accept raw writes when the file is pre-allocated.
        //
        // -S alone still writes those zeros to the target, which allocates them
        // on LVM-thin: --target-is-zero skips them when the new volume already
        // reads as zero.
        //
        // executeSSH defaults to a 30s timeout which is far too short for a
        // multi-GB write; diskCopyTimeoutMs allows for the size of the disk.
        await appendLog(jobId, `${diskTag} Importing to block device ${devicePath} (sparse-aware)...`)
        const targetIsZero = await freshVolumeReadsAsZero({
          connectionId: config.targetConnectionId, nodeIp, storageType: target.type, devicePath,
        })
        const importResult = await executeSSH(
          config.targetConnectionId, nodeIp,
          `qemu-img convert -n${targetIsZero ? " --target-is-zero" : ""} -p -S 4K -f ${v2vOutputFormat(directWriteDir)} -O raw ${shellEscape(diskPath)} ${shellEscape(devicePath)} 2>&1`,
          diskCopyTimeoutMs(sizeBytes), { op: 'migration.v2v' },
        )
        if (!importResult.success) {
          throw new Error(`Block write failed for ${diskFile}: ${importResult.error || importResult.output}`)
        }

        // The copy that was just made (converted image -> block device) is the
        // one handed over: sample it on both sides before the attach (roadmap#1).
        // virt-v2v's output is raw here (qcow2 only in direct-write mode).
        await verifyConvertedImage({
          connectionId: config.targetConnectionId, nodeIp, diskIndex: disk.sourceIndex, imagePath: diskPath, devicePath,
          format: v2vOutputFormat(directWriteDir),
          fallbackSizeBytes: sizeBytes, sourceCapacityBytes: disk.capacityBytes,
          settings: integrity, fault, log: (m, l) => appendLog(jobId, m, l),
        })

        // Unmap RBD if we mapped it
        if (rbdMapped) {
          await executeSSH(config.targetConnectionId, nodeIp, `rbd unmap ${shellEscape(devicePath)}`, undefined, { op: 'migration.v2v' }).catch(() => {})
        }

        // Attach disk via PVE API
        const attachBody = new URLSearchParams({
          [diskSlot]: `${volumeId}${diskDriveOpts(disk, diskSlot, target.type)}`,
        })
        try {
          await pveSetVmConfig(pveConn, config.targetNode, targetVmid!, attachBody)
          await appendLog(jobId, `${diskLabel} imported and attached as ${diskSlot}`, "success")
        } catch (attachErr: any) {
          await appendLog(jobId, `Warning: Could not auto-attach ${diskSlot}: ${attachErr.message}`, "warn")
        }
      }

      nextDiskNum++
    }

    // Set boot order — must match the slot of the first data disk. Three cases:
    //   - Windows (any firmware) → sata0 (see useWinSataBoot: AHCI built-in is the
    //     robust way to survive a fragile viostor registry injection, VM always boots)
    //   - Windows-without-block-driver → virtio0 (viostor/virtio-blk fallback)
    //   - Everything else (Linux, etc.) → scsi0
    const bootSlot = v2vDiskSlot(0, bus)
    await pveSetVmConfig(pveConn, config.targetNode, targetVmid!, new URLSearchParams({ boot: `order=${bootSlot}` }))
    await appendLog(jobId, `Boot order set to ${bootSlot}`, "success")

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── PHASE 7: Finish ──
    await appendLog(jobId, "Cleaning up temporary files...")
    await executeSSH(config.targetConnectionId, nodeIp, `rm -rf ${shellEscape(outputDir)}`, undefined, { op: 'migration.v2v' }).catch(() => {})
    if (config.sourceType === "esxi-direct") {
      const left = await cleanupEsxiDirectAccess(nodeIp, 120_000)
      if (left.length > 0) await appendLog(jobId, `ESXi access cleanup incomplete: ${left.join("; ")}`, "warn")
    }
    if (directWriteDir) {
      // Direct-write mode (#292): the rm above removed the staging dir on the
      // target storage; the temp dir (NFC downloads, synthesized XML) is a
      // separate path there and needs its own removal.
      await executeSSH(config.targetConnectionId, nodeIp, `rm -rf ${shellEscape(tempDir)}`, undefined, { op: 'migration.v2v' }).catch(() => {})
    }

    // Unmount Hyper-V share if we mounted it
    if (hypervMounted) {
      await appendLog(jobId, "Unmounting Hyper-V SMB share...")
      await executeSSH(config.targetConnectionId, nodeIp, `umount ${hypervMount} && rmdir ${hypervMount}`, undefined, { op: 'migration.v2v' }).catch(() => {})
    }

    if (config.startAfterMigration) {
      await appendLog(jobId, "Starting VM on Proxmox...")
      await startMigratedVm({ conn: pveConn, node: config.targetNode, vmid: targetVmid!, log: (m, l) => appendLog(jobId, m, l), startedMessage: "VM started" })
    }

    // Optional qcow2 conversion (#595): after the disks are attached and after
    // the optional start — on a running VM PVE does move_disk as a live
    // drive-mirror, no extra downtime. The helper gates itself (opt-in, storage
    // default format, free space) and NEVER throws: a conversion problem leaves
    // the disks raw, not the migration failed. File-based imports skip
    // naturally: their storage does not default to qcow2 the LVM way, and `qm
    // disk import --format qcow2` already produced qcow2 files.
    await convertDisksToQcow2({
      enabled: config.convertDisksToQcow2 === true,
      conn: pveConn, node: config.targetNode, vmid: targetVmid!,
      targetStorage: config.targetStorage, volumes: blockVolumes,
      log: (m, l) => appendLog(jobId, m, l),
      setPhase: p => updateJob(jobId, "converting_disks", { progress: p }),
    })

    await updateJob(jobId, "completed", { progress: 100 })
    // Non-fatal: a failing log append after the terminal write must not throw
    // us into the catch, which would flip a completed job to "failed" (#608).
    await appendLog(jobId, `Migration completed successfully! VM ${targetVmid} is ready on ${config.targetNode}.`, "success").catch(() => {})

    const { audit } = await import("@/lib/audit")
    await audit({
      action: "create",
      category: "migration",
      resourceType: "vm",
      resourceId: String(targetVmid),
      resourceName: createParams.name || config.sourceVmName,
      details: {
        source: `${config.sourceType} ${config.sourceVmName} (${config.sourceConnectionId})`,
        target: `${config.targetNode}/${config.targetStorage}`,
        method: "virt-v2v",
      },
      status: "success",
    })

    // Cleanup: Nutanix images + downloaded disks (on success)
    if (nutanixImageUuids.length > 0) {
      try {
        const sourceConn = await prisma.connection.findUnique({
          where: { id: config.sourceConnectionId },
          select: { baseUrl: true, apiTokenEnc: true, insecureTLS: true },
        })
        if (sourceConn?.apiTokenEnc) {
          const creds = decryptSecret(sourceConn.apiTokenEnc)
          const colonIdx = creds.indexOf(":")
          const { NutanixClient } = await import("@/lib/nutanix/client")
          const ntxClient = new NutanixClient({
            baseUrl: sourceConn.baseUrl,
            username: colonIdx > 0 ? creds.substring(0, colonIdx) : "admin",
            password: colonIdx > 0 ? creds.substring(colonIdx + 1) : creds,
            insecureTLS: sourceConn.insecureTLS,
          })
          for (const imageUuid of nutanixImageUuids) {
            await ntxClient.deleteImage(imageUuid).catch(() => {})
          }
          await appendLog(jobId, `Cleaned up ${nutanixImageUuids.length} Nutanix image(s)`, "info")
        }
      } catch { /* best effort */ }
    }
    // Clean up downloaded disk files
    try {
      const pveConn = await getConnectionById(config.targetConnectionId)
      const nodeIp = await resolveNodeSshEndpoint(pveConn, config.targetNode)
      const nutanixDownloadDir = `${tempBase}/nutanix-${jobId}`
      await executeSSH(config.targetConnectionId, nodeIp, `rm -rf ${shellEscape(nutanixDownloadDir)}`, undefined, { op: 'migration.v2v' }).catch(() => {})
    } catch { /* best effort */ }
  } catch (err: any) {
    const errorMsg = err?.message || String(err)
    // Terminal status first, and nothing may prevent it: appendLog is a
    // read-modify-write of the unbounded logs JSONB, and when it used to run
    // first a failing log write skipped the "failed" write entirely, leaving
    // the row "in progress" forever (#608). Cleanup below must also still run.
    // A cancelled job stays "cancelled": the cancel route wrote it, this run
    // used to overwrite it with "failed".
    await updateJob(jobId, isCancelled(jobId) ? "cancelled" : "failed", { error: errorMsg }).catch(() => {})
    await appendLog(jobId, `Migration failed: ${errorMsg}`, "error").catch(() => {})

    // Live migration: we may have left a snapshot on the source VM. Remove it
    // if possible so the source keeps running cleanly. Skip if the source is
    // already powered off (livePoweredOff=true means cutover succeeded; the
    // snapshot was either removed at that point or is a harmless leftover).
    if (liveSnapshotMor && vmwareSession && !livePoweredOff) {
      try {
        // Failure cleanup: the job is already dead, so bound the wait rather
        // than hold the pipeline open for hours reporting an error.
        await soapRemoveSnapshot(vmwareSession, liveSnapshotMor, true, { timeoutMs: SNAPSHOT_REMOVE_TERMINAL_TIMEOUT_MS })
        await appendLog(jobId, "Removed leftover live-migration snapshot on source VM", "info")
      } catch (snapCleanupErr: any) {
        await appendLog(
          jobId,
          `Warning: failed to remove live-migration snapshot on source VM: ${snapCleanupErr?.message || String(snapCleanupErr)}. ` +
          `Remove it manually via vCenter (VM "${config.sourceVmName}" > Snapshots > Delete All).`,
          "warn",
        )
      }
      liveSnapshotMor = null
    }

    // Cleanup: temp files. Use a longer SSH timeout because the PVE node is
    // often under stress from the same condition that caused the migration
    // failure (SSH contention, disk full, overloaded orchestrator). Previously
    // we used silent .catch(() => {}) which swallowed cleanup failures and
    // let /tmp fill up across successive failed migrations until the next
    // migration hit "no space left on device" mid-run.
    const CLEANUP_TIMEOUT_MS = 120_000
    const failedCleanups: string[] = []
    try {
      const pveConn = await getConnectionById(config.targetConnectionId)
      const nodeIp = await resolveNodeSshEndpoint(pveConn, config.targetNode)
      const rmOutput = await executeSSH(config.targetConnectionId, nodeIp, `rm -rf ${shellEscape(outputDir)}`, CLEANUP_TIMEOUT_MS, { op: 'migration.v2v' })
      if (!rmOutput.success) failedCleanups.push(`${outputDir}: ${rmOutput.error || "unknown"}`)
      if (directWriteDir) {
        // Direct-write mode (#292): the rm above covered the staging dir on the
        // PRODUCTION storage — leftovers there are worse than leftovers on /tmp,
        // so this path runs on every failure and cancellation. The temp dir is
        // a distinct path in this mode and needs its own removal.
        const rmTemp = await executeSSH(config.targetConnectionId, nodeIp, `rm -rf ${shellEscape(tempDir)}`, CLEANUP_TIMEOUT_MS, { op: 'migration.v2v' })
        if (!rmTemp.success) failedCleanups.push(`${tempDir}: ${rmTemp.error || "unknown"}`)
      }
      const rmPw = await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(pwFile)}`, CLEANUP_TIMEOUT_MS, { op: 'migration.v2v' })
      if (!rmPw.success) failedCleanups.push(`${pwFile}: ${rmPw.error || "unknown"}`)
      failedCleanups.push(...await cleanupEsxiDirectAccess(nodeIp, CLEANUP_TIMEOUT_MS))
      const nutanixDownloadDir = `${tempBase}/nutanix-${jobId}`
      const rmNut = await executeSSH(config.targetConnectionId, nodeIp, `rm -rf ${shellEscape(nutanixDownloadDir)}`, CLEANUP_TIMEOUT_MS, { op: 'migration.v2v' })
      if (!rmNut.success) failedCleanups.push(`${nutanixDownloadDir}: ${rmNut.error || "unknown"}`)
      if (hypervMounted) {
        const umountRes = await executeSSH(config.targetConnectionId, nodeIp, `umount ${hypervMount} && rmdir ${hypervMount}`, CLEANUP_TIMEOUT_MS, { op: 'migration.v2v' })
        if (!umountRes.success) failedCleanups.push(`umount ${hypervMount}: ${umountRes.error || "unknown"}`)
      }
    } catch (cleanupErr: any) {
      failedCleanups.push(`cleanup setup: ${cleanupErr?.message || String(cleanupErr)}`)
    }
    if (failedCleanups.length > 0) {
      await appendLog(
        jobId,
        `Warning: ${failedCleanups.length} cleanup step(s) failed on the PVE node. Manual removal may be needed to reclaim disk space:\n- ${failedCleanups.join("\n- ")}`,
        "warn",
      )
    }

    // Cleanup: Nutanix images created for disk export
    if (nutanixImageUuids.length > 0) {
      try {
        const sourceConn = await prisma.connection.findUnique({
          where: { id: config.sourceConnectionId },
          select: { baseUrl: true, apiTokenEnc: true, insecureTLS: true },
        })
        if (sourceConn?.apiTokenEnc) {
          const creds = decryptSecret(sourceConn.apiTokenEnc)
          const colonIdx = creds.indexOf(":")
          const { NutanixClient } = await import("@/lib/nutanix/client")
          const ntxClient = new NutanixClient({
            baseUrl: sourceConn.baseUrl,
            username: colonIdx > 0 ? creds.substring(0, colonIdx) : "admin",
            password: colonIdx > 0 ? creds.substring(colonIdx + 1) : creds,
            insecureTLS: sourceConn.insecureTLS,
          })
          for (const imageUuid of nutanixImageUuids) {
            await ntxClient.deleteImage(imageUuid).catch(() => {})
          }
          await appendLog(jobId, `Cleaned up ${nutanixImageUuids.length} Nutanix image(s)`, "info")
        }
      } catch {
        // Best effort cleanup
      }
    }

    // Cleanup: if we created a VM, try to destroy it. Surface failures as a
    // warning so the user knows a zombie VM ID may still occupy the Proxmox
    // cluster (and its zvol/qcow2 disk on the target storage). Silent
    // cleanup failures here previously caused VMID reuse collisions on the
    // next migration attempt.
    // Only when the create call actually succeeded: before that, the VMID is a
    // reservation, no VM exists, and destroying "it" would either 500 on a
    // missing config or, worse with a user-picked VMID, delete somebody else's
    // VM that happens to hold that id.
    if (vmCreated && targetVmid && config.targetConnectionId) {
      try {
        const pveConn = await getConnectionById(config.targetConnectionId)
        const disks = await destroyPveVm(pveConn, config.targetNode, targetVmid)
        await appendLog(jobId, withKeptNote(`Cleaned up partial VM ${targetVmid}`, disks), "warn")
      } catch (delErr: any) {
        const delMsg = delErr?.message || String(delErr)
        // PVE reports a missing guest config as a 500 on the DELETE. Nothing is
        // left behind in that case, so it is not something to act on.
        if (/does not exist/i.test(delMsg)) {
          await appendLog(jobId, `Partial VM ${targetVmid} was already gone, nothing to clean up`, "info")
        } else {
          await appendLog(
            jobId,
            `Warning: failed to destroy partial VM ${targetVmid}: ${delMsg}. ` +
            `Remove it manually via 'qm destroy ${targetVmid} --purge --destroy-unreferenced-disks' to free the VMID and its disk space.`,
            "warn",
          )
        }
      }
    }
  } finally {
    // The VMID reserved for this job is either created on the cluster or unused now.
    releaseVmids(jobId)
    stopHeartbeat()
    // Always close the vCenter SOAP session if one is open. Leaving it dangling
    // would slowly exhaust vCenter's session pool (default cap ~250). Idempotent
    // and fault-tolerant: we never want cleanup to mask the real migration error.
    if (vmwareSession) {
      await soapLogout(vmwareSession).catch(() => {})
      vmwareSession = null
    }
    // Remove NFC-downloaded VMDK files. virt-v2v has already consumed them on
    // the success path; on failure the partials are useless and will accumulate
    // on the PVE node's temp storage if not cleaned. The runVcenterNfcExport
    // helper does its own cleanup on internal errors, but cleanup here is the
    // safety net for failures further down the pipeline (after NFC succeeded).
    if (nfcDownloadedDisks.length > 0) {
      const nfcFailed: string[] = []
      try {
        const pveConn = await getConnectionById(config.targetConnectionId)
        const nodeIp = await resolveNodeSshEndpoint(pveConn, config.targetNode)
        for (const p of nfcDownloadedDisks) {
          const rmRes = await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(p)}`, 120_000, { op: 'migration.v2v' })
          if (!rmRes.success) nfcFailed.push(`${p}: ${rmRes.error || "unknown"}`)
        }
      } catch (e: any) {
        nfcFailed.push(`connection lookup: ${e?.message || String(e)}`)
      }
      if (nfcFailed.length > 0) {
        await appendLog(
          jobId,
          `Warning: failed to remove ${nfcFailed.length} NFC-downloaded VMDK(s). Manual cleanup may be needed:\n- ${nfcFailed.join("\n- ")}`,
          "warn",
        ).catch(() => {})
      }
    }
    stopOperatorSignalWatch(jobId)
    cancelledJobs.delete(jobId)
    rootChoiceRequests.delete(jobId)
    jobPrisma.delete(jobId)
  }
}
