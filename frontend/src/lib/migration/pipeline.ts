/**
 * ESXi → Proxmox VE migration pipeline
 *
 * Flow:
 * 1. Pre-flight checks (ESXi reachable, PVE reachable, VM config, disk space)
 * 2. Retrieve full VM config from ESXi via SOAP
 * 3. Create empty VM shell on Proxmox via API
 * 4. For each disk:
 *    - Block storage (LVM, ZFS, RBD): pvesm alloc → stream raw data directly to device (no temp files)
 *    - File-based storage (dir, NFS, CIFS): download to storage path → convert →
 *      rename into the storage (adopt), with qm disk import as fallback (#292)
 * 5. Attach disks, configure boot order
 * 6. Optionally start the VM
 *
 * Data flows ESXi → Proxmox directly (not through ProxCenter).
 * ProxCenter orchestrates via SSH commands + PVE API.
 */

import { getTenantPrisma } from "@/lib/tenant"
import { startOperatorSignalWatch, stopOperatorSignalWatch } from "@/lib/migration/operator-signals"
import { decryptSecret } from "@/lib/crypto/secret"
import { getConnectionById } from "@/lib/connections/getConnection"
import { pveFetch } from "@/lib/proxmox/client"
import { reserveTargetVmid } from "./reserve-target-vmid"
import { releaseVmids } from "./vmid-reservation"
import { executeSSH, shellEscape } from "@/lib/ssh/exec"
import { formatSshEndpoint, resolveSshTargetPort, sshTargetHost, type SshTarget } from "@/lib/ssh/node-endpoint-core"
import { soapLogin, soapLogout, soapGetVmConfig, parseVmConfig, soapNameDistributedNics, buildVmdkDownloadUrl, buildVmdkDescriptorUrl, extractProp, soapCreateSnapshot, soapRemoveAllSnapshots, soapPowerOffVm, soapExportVm, soapWaitForNfcLease, soapNfcLeaseProgress, soapNfcLeaseComplete, soapNfcLeaseAbort, SNAPSHOT_REMOVE_TERMINAL_TIMEOUT_MS } from "@/lib/vmware/soap"
import { mapEsxiToPveConfig, isWindowsVm } from "./configMapper"
import { warnIfEl10OnLowCpu } from "./el10-check"
import { describeOverrides, diskDriveOptions, planDiskTargets, describeDiskPlan, bytesPerStorage, type MigrationDiskMapping, type MigrationHardwareOverrides, type MigrationNicMapping, type MigrationNetworkMapEntry, type MigrationDiskOptions } from "./target-overrides"
import { coldStorageTarget, coldStorages, localVolumeKinds, describeStorageSpace, storageSpaceShortfall, type ColdStorageTarget } from "./cold-disk-targets"
import type { SoapSession, EsxiVmConfig, EsxiDiskInfo, NfcLeaseDeviceUrl } from "@/lib/vmware/soap"
import { executeSSHWithTimeout } from "./ssh-long-exec"
import { esxiHostKeyFailure, esxiHostKeyProbeCommand, esxiSshHost, esxiStrictSshfsOptions, esxiStrictSshOptions, loadEsxiHostTrust, qemuHostKeyCheck, qemuHostKeyCheckOption, stageEsxiKnownHosts, type EsxiHostTrust } from "./esxi-host-trust"
import {
  allocateAndMapBlockVolume, nextFreeDiskName, volumesToFree,
  PVESM_FREE_TIMEOUT_MS, type AllocatedVolume,
} from "./pvesm-alloc"
import { adoptImportAndAttachFileVolume } from "./adopt-file-volume"
import { pveSetVmConfig, destroyPveVm } from "./pve-vm-config"
import { withKeptNote } from "@/lib/proxmox/unreferencedDisks"
import { waitForPveTask, getNodeSshEndpointForMigration } from "./pve-tasks"
import { convertDisksToQcow2 } from "./qcow2-convert"
import { startMigratedVm } from "./start-migrated-vm"
import { buildUefiInjectScript } from "./uefi-inject"
import { startJobHeartbeat } from "./job-heartbeat"
import { capturePipelineStatus, writePipelineExit } from "./pipe-exit"
import { interpretPollExit, MAX_CONSECUTIVE_POLL_FAILURES } from "./poll-exit"
import { assertAbsPath } from "@/lib/ssh/validate"
import {
  authorizedKeysDeployCommand, authorizedKeysRevokeCommand, ddCopyScript, ddReadCommand, esxiKeyLoginProbeCommand,
  esxiSshCommand, fileExistsCommand, fileSizeCommand, listDirCommand, parseBackgroundPid, qemuImgConvertScript,
  qemuImgInfoCommand, qemuImgSshProbeCommand, qemuNbdServeCommand, qemuOptionValue, readlinkCommand, sshfsMountCommand,
  sshpassEsxiCommand, esxiPasswordStdin, vmfsPath, vmkfstoolsCloneCommand, vmkfstoolsDeleteCommand, writeScriptCommand,
  detachedScriptCommand, esxiStopCloneWorkersCommand, pvesmFreeVerifiedCommand, stopProcessGroupCommand,
} from "./remote-commands"
import { verifyDiskIntegrity, faultInjectionFromEnv, type RegionSource } from "./integrity"
import { resolveIntegritySettings } from "./integrity-target"
import { vtpmPreflightWarning, vtpmCreatedLine } from "./vtpm"

type MigrationStatus = "pending" | "preflight" | "creating_vm" | "transferring" | "configuring" | "converting_disks" | "completed" | "failed" | "cancelled"

interface MigrationConfig {
  sourceConnectionId: string
  sourceVmId: string
  targetConnectionId: string
  targetNode: string
  targetStorage: string
  networkBridge: string
  /**
   * Optional 802.1Q VLAN tag (1-4094) appended to net0 as `tag=N`. Empty/undefined
   * means access port on the bridge's native VLAN. ESXi portgroup VLAN is not
   * imported automatically — the user picks the tag in the migration dialog.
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
  migrationType?: "cold" | "live" | "sshfs_boot"
  transferMode?: "https" | "sshfs" | "auto"
  // User-selected temp directory on the PVE node for large intermediate files
  // (SSHFS mount root, VMDK dumps, vmkfstools clone targets). Defaults to /tmp
  // when unset, but /tmp is typically a tiny tmpfs on PVE so the user should
  // pick a real filesystem with enough free space.
  tempStorage?: string
  // User-supplied target VMID. When set, used directly instead of
  // `/cluster/nextid`; PVE rejects the create call if it's already taken,
  // and we surface that error instead of silently falling back.
  targetVmid?: number
}

interface LogEntry {
  ts: string
  msg: string
  level: "info" | "success" | "warn" | "error"
}

let cancelledJobs = new Set<string>()

export function cancelMigrationJob(jobId: string) {
  cancelledJobs.add(jobId)
}

// Per-job tenant-scoped prisma instances (set at pipeline start, used by helpers)
const jobPrisma = new Map<string, any>()

function getPrismaForJob(jobId: string) {
  return jobPrisma.get(jobId)
}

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

async function appendLog(id: string, msg: string, level: LogEntry["level"] = "info") {
  const prisma = getPrismaForJob(id)
  const job = await prisma.migrationJob.findUnique({ where: { id }, select: { logs: true, progress: true } })
  const logs: LogEntry[] = (job?.logs as LogEntry[] | null) ?? []
  logs.push({ ts: new Date().toISOString(), msg, level, progress: job?.progress ?? 0 } as any)
  await prisma.migrationJob.update({ where: { id }, data: { logs } })
}

function isCancelled(jobId: string): boolean {
  return cancelledJobs.has(jobId)
}

/** Wait for a cleanup command on the ESXi host (stop this job's clone workers, remove a clone). */
const ESXI_CLEANUP_TIMEOUT_MS = 5 * 60_000

/** SIGTERM grace of a copy's stop: dd, curl and qemu-img end at once, SIGKILL covers one stuck in I/O. */
const TRANSFER_STOP_GRACE_SEC = 5

/**
 * Stop the process group of a copy started with detachedScriptCommand: the
 * script and the dd, curl, qemu-img or ssh it runs. `kill <pid>` reached only
 * the script, and the copy went on writing the target volume after a cancel,
 * so the cleanup could not free it (roadmap#217).
 */
function stopTransferCommand(pid: string): string {
  return stopProcessGroupCommand(pid, TRANSFER_STOP_GRACE_SEC)
}


/** Power off VM with fallback to manual power off for free ESXi license */
async function powerOffSourceVm(jobId: string, session: SoapSession, vmid: string): Promise<void> {
  try {
    await soapPowerOffVm(session, vmid)
    await appendLog(jobId, "Source VM powered off", "success")
  } catch (e: any) {
    const msg = e?.message || String(e)
    if (msg.includes("InvalidPowerState") || msg.includes("poweredOff")) {
      await appendLog(jobId, "VM was already powered off", "info")
    } else if (msg.includes("license") || msg.includes("prohibits")) {
      await appendLog(jobId, "Cannot power off via API (ESXi license restriction). Please power off the VM manually now.", "warn")
      let powered = true
      for (let attempt = 0; attempt < 24; attempt++) {
        await new Promise(r => setTimeout(r, 5000))
        const xml = await soapGetVmConfig(session, vmid)
        if (extractProp(xml, "runtime.powerState") === "poweredOff") { powered = false; break }
      }
      if (powered) {
        await appendLog(jobId, "VM still running after 120s — proceeding anyway (disk image may be crash-consistent)", "warn")
      } else {
        await appendLog(jobId, "VM powered off manually", "success")
      }
    } else {
      throw e
    }
  }
}

/**
 * Main migration pipeline — runs async after HTTP response
 */
/** A private key as a file wants it: ending with a newline. */
function withTrailingNewline(key: string): string {
  return key.endsWith("\n") ? key : `${key}\n`
}

export async function runMigrationPipeline(jobId: string, config: MigrationConfig, tenantId = 'default'): Promise<void> {
  // Set once the ESXi SSH secret is staged on the node, run when the job ends.
  let removeEsxiSecret: (() => Promise<void>) | null = null
  let removeEsxiKnownHosts: (() => Promise<void>) | null = null
  // Register tenant-scoped prisma for this job
  const prisma = getTenantPrisma(tenantId)
  jobPrisma.set(jobId, prisma)
  // The cancel route fills `cancelledJobs` from whichever module instance it
  // was compiled into, which is not necessarily this one, so mirror the row's
  // own verdict into the set this run polls (lib/migration/operator-signals).
  await startOperatorSignalWatch(prisma, jobId, signals => {
    if (signals.cancelled) cancelledJobs.add(jobId)
  })

  let soapSession: SoapSession | null = null
  let targetVmid: number | null = null
  /**
   * True only once PVE accepted the create call. `targetVmid` is set earlier
   * (reserved via /cluster/nextid, or taken from the user's pick), so gating the
   * cleanup on it alone could destroy a VM this job never created: with a
   * user-supplied VMID that is already taken, the create fails with "already
   * exists" and the cleanup would then purge the pre-existing VM holding that id
   * (#738, same class as the misleading "failed to destroy partial VM" warning).
   */
  let vmCreated = false
  // `<storage path>/images/<vmid>` of every file-based target storage this run
  // created (#317, lot 2: one per distinct storage), so the failure path sweeps
  // the temp files of each of them.
  const storageTempDirs: string[] = []
  // Block volumes pvesm-alloc'd during the run. Lifted to function scope
  // (was previously declared inside the main try) so the catch block can
  // free orphan LVM/RBD allocations when streaming fails before attach
  // (issue #312). pvesm-alloc.ts:18 documents this cleanup contract.
  // `attached` is set by attachBlockDisk() after a successful PVE config
  // update so the cleanup only frees true orphans, never volumes the VM
  // already references (the VM-level DELETE handles those).
  const allocatedVolumes: AllocatedVolume[] = []
  // File volumes turned into PVE volumes by rename during this run (#292).
  // Name reservation only, so two disks never claim the same vm-<vmid>-disk-<N>.
  // Deliberately NOT in allocatedVolumes: that registry drives volumesToFree(),
  // which pvesm-frees non-attached volumes on failure — and the pre-#292
  // behaviour on a late failure was to leave an unused disk behind, never to
  // delete the converted image. Keep it that way.
  const adoptedVolumes: AllocatedVolume[] = []
  // Base directory for large intermediate files on the PVE node (SSHFS mount, VMDK dumps,
  // vmkfstools clone targets). User-selectable; falls back to /tmp for backwards compat.
  // /tmp is often a tiny tmpfs on Proxmox — a multi-GB disk transfer will saturate it.
  let tempBase = (config.tempStorage && config.tempStorage.trim()) ? config.tempStorage.trim() : '/tmp'
  while (tempBase.endsWith('/')) tempBase = tempBase.slice(0, -1)
  // Request data that reaches dozens of node-side commands: only a plain absolute path passes.
  assertAbsPath(tempBase)

  // Liveness signal for the orphan sweep (#608): bump updatedAt while the job
  // runs so a long silent step (#606) is never mistaken for a dead process.
  const stopHeartbeat = startJobHeartbeat({ jobId, prisma })

  try {
    // ── STEP 0: Pre-flight ──
    await updateJob(jobId, "preflight")
    await appendLog(jobId, "Starting pre-flight checks...")

    // Get ESXi connection (include SSH fields for live migration via dd)
    const esxiConn = await prisma.connection.findUnique({
      where: { id: config.sourceConnectionId },
      select: {
        id: true, name: true, baseUrl: true, apiTokenEnc: true, insecureTLS: true, type: true,
        sshEnabled: true, sshPort: true, sshUser: true, sshAuthMethod: true, sshKeyEnc: true, sshPassEnc: true,
      },
    })
    if (!esxiConn || esxiConn.type !== "vmware") {
      throw new Error("ESXi connection not found")
    }

    const creds = decryptSecret(esxiConn.apiTokenEnc)
    const colonIdx = creds.indexOf(":")
    const username = colonIdx > 0 ? creds.substring(0, colonIdx) : "root"
    const password = colonIdx > 0 ? creds.substring(colonIdx + 1) : creds
    const esxiUrl = esxiConn.baseUrl.replace(/\/$/, "")

    // Get PVE connection
    const pveConn = await getConnectionById(config.targetConnectionId)
    await appendLog(jobId, `Connecting to ESXi host ${esxiUrl}...`)

    // SOAP login
    soapSession = await soapLogin(esxiUrl, username, password, esxiConn.insecureTLS)
    await appendLog(jobId, `Authenticated as ${username}`, "success")

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── STEP 1: Get VM config from ESXi ──
    await appendLog(jobId, `Retrieving VM configuration for "${config.sourceVmId}"...`)
    const vmXml = await soapGetVmConfig(soapSession, config.sourceVmId)
    const vmConfig = parseVmConfig(vmXml)
    // Port group names of distributed-switch NICs, for the bulk network table (ui#1333).
    await soapNameDistributedNics(soapSession, vmConfig.nics)
    // EL10 on a CPU type below x86-64-v3 does not boot (#1000): say it now.
    await warnIfEl10OnLowCpu({ session: soapSession, vmid: config.sourceVmId, guest: vmConfig, cpuType: config.cpuType, log: m => appendLog(jobId, m, "warn") })

    await appendLog(
      jobId,
      `VM config: ${vmConfig.numCPU} vCPU, ${(vmConfig.memoryMB / 1024).toFixed(1)} GB RAM, ${vmConfig.disks.length} disk(s), firmware=${vmConfig.firmware}`,
      "success"
    )

    // Per-disk choices (#317, lot 2), applied before anything is sized, created
    // or copied: an excluded disk vanishes from every later step (it drives
    // neither the vSAN check nor the transfer mode), and from here on disk i of
    // vmConfig.disks lands on diskPlan.kept[i].storage.
    const diskPlan = planDiskTargets(vmConfig.disks, config.disks, config.targetStorage)
    const planLine = describeDiskPlan(diskPlan, config.targetStorage)
    if (planLine) await appendLog(jobId, planLine)
    vmConfig.disks = diskPlan.kept.map(k => k.disk)

    await updateJob(jobId, "preflight", {
      sourceVmName: vmConfig.name,
      totalDisks: vmConfig.disks.length,
      totalBytes: BigInt(vmConfig.disks.reduce((sum, d) => sum + d.capacityBytes, 0)),
    })
    // vTPM awareness (roadmap#1): the TPM state stays in vSphere; the target
    // gets an empty TPM 2.0 and the operator needs the BitLocker recovery key.
    if (vmConfig.hasVtpm) await appendLog(jobId, vtpmPreflightWarning(), "warn")
    // Post-copy integrity check (roadmap#1): knobs from the target PVE connection (Migrations tab),
    // read once per job; the test hook is an env var of dev builds only.
    const integrity = await resolveIntegritySettings(config.targetConnectionId)
    const fault = faultInjectionFromEnv()

    // Handle VM power state based on migration type
    const isLive = config.migrationType === "live"
    const isSshfsBoot = config.migrationType === "sshfs_boot"

    // Check if ESXi SSH is available (used as fallback if HTTPS download fails)
    const esxiSshAvailable = esxiConn.sshEnabled && (esxiConn.sshKeyEnc || esxiConn.sshPassEnc)

    if (isSshfsBoot && !esxiSshAvailable) {
      throw new Error("SSHFS Boot migration requires SSH to be configured on the ESXi connection.")
    }

    if (vmConfig.powerState === "poweredOn") {
      if (isLive) {
        await appendLog(jobId, "VM is running - live migration will clone disks on ESXi via vmkfstools, then transfer (minimal downtime)", "info")
      } else if (isSshfsBoot) {
        await appendLog(jobId, "VM is powered on - powering off for SSHFS Boot migration (VM will boot on Proxmox from remote disks within seconds)...", "warn")
        await powerOffSourceVm(jobId, soapSession!, config.sourceVmId)
      } else {
        // Cold migration: VM must be off
        await appendLog(jobId, "VM is powered on - powering off for offline migration...", "warn")
        await powerOffSourceVm(jobId, soapSession!, config.sourceVmId)
      }
    }

    // Check snapshots (in live mode, existing snapshots are handled later - we remove them before creating ours)
    if (vmConfig.snapshotCount > 0 && !isLive) {
      await appendLog(jobId, `Warning: VM has ${vmConfig.snapshotCount} snapshot(s). Disk data will be from current state.`, "warn")
    }

    // Check disks have datastore info
    for (const disk of vmConfig.disks) {
      if (!disk.datastoreName || !disk.relativePath) {
        throw new Error(`Disk "${disk.label}" has no datastore path: ${disk.fileName}`)
      }
    }

    // Check for vSAN datastores. This pipeline is the direct-ESXi path (vCenter sources
    // route through v2v-pipeline which uses NFC leases and handles vSAN natively). On vSAN:
    //   - `vmkfstools -i` clone fails ("Function not implemented") — blocks Live mode
    //   - `-flat.vmdk` does not exist as a POSIX file, only the descriptor which references
    //     `vsan://` URIs that neither qemu-img nor HTTP /folder/ can resolve — blocks Cold mode
    // Both failures are about reading vSAN as FILES, which is what this pipeline does. The
    // warm path does not: it reads through VDDK, the disk API, and copies vSAN-backed disks
    // over this very same direct ESXi connection (verified 2026-08-15 against a vsanDatastore
    // source, full copy + delta passes + verify, no vCenter in the picture). So the error
    // offers warm first and vCenter second, instead of claiming vSAN needs vCenter at all.
    const vsanDisks = vmConfig.disks.filter(d => d.datastoreName.toLowerCase().includes('vsan'))
    if (vsanDisks.length > 0) {
      const dsNames = [...new Set(vsanDisks.map(d => d.datastoreName))].join(', ')
      throw new Error(
        `Source VM has disks on vSAN (${dsNames}). A cold migration cannot read them through a direct ESXi connection: ` +
        `vSAN keeps no -flat.vmdk file, and the descriptor points at vsan:// URIs that neither qemu-img nor the HTTPS ` +
        `datastore endpoint can resolve. Two ways forward: run a warm migration, which reads through VDDK and handles ` +
        `vSAN on this same ESXi connection, or add a vCenter connection that manages this host and migrate from there.`
      )
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // Verify PVE SSH connectivity
    const nodeIp = await getNodeSshEndpointForMigration(prisma, config.targetConnectionId, config.targetNode, pveConn.baseUrl)

    // The ESXi SSH secret of this job, staged on the node once, through stdin
    // into a file only root reads, and removed when the job ends.
    const esxiSecretFile = `/tmp/proxcenter-mig-${jobId}-esxi.secret`
    let esxiSecretStaged = false

    // The ESXi host keys confirmed in ProxCenter, written once to a file on
    // the node that every ssh/sshfs/QEMU client of the job checks against.
    // Loaded before any ESXi credential is staged: an unconfirmed host stops
    // the job before a secret could reach an impostor.
    const esxiKnownHostsFile = `/tmp/proxcenter-mig-${jobId}-esxi.known_hosts`
    let esxiTrust: EsxiHostTrust | null = null
    async function ensureEsxiHostTrust(): Promise<EsxiHostTrust> {
      if (esxiTrust) return esxiTrust
      const trust = await loadEsxiHostTrust(esxiSshHost(esxiUrl), esxiConn!.sshPort || 22, esxiKnownHostsFile)
      const { command, stdin } = stageEsxiKnownHosts(trust)
      const res = await executeSSH(config.targetConnectionId, nodeIp, command, 30_000, { stdin })
      if (!res.success) throw new Error(`Cannot write the ESXi host keys on the node: ${res.error || "unknown error"}`)
      removeEsxiKnownHosts = async () => {
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(esxiKnownHostsFile)}`).catch(() => undefined)
      }
      const probe = await executeSSH(config.targetConnectionId, nodeIp,
        esxiHostKeyProbeCommand(esxiKnownHostsFile, esxiConn!.sshUser || "root", esxiSshHost(esxiUrl), esxiConn!.sshPort || 22))
      const refusal = esxiHostKeyFailure(trust.endpoint, probe.output, probe.error)
      if (refusal) throw new Error(refusal)
      esxiTrust = trust
      await appendLog(jobId, `ESXi host key checked against ProxCenter: ${trust.keyTypes.join(", ")} of ${trust.endpoint}`, "info")

      return trust
    }

    async function stageEsxiSecret(): Promise<void> {
      if (esxiSecretStaged) return
      await ensureEsxiHostTrust()
      const isKey = esxiConn!.sshAuthMethod === "key" && !!esxiConn!.sshKeyEnc
      const secret = isKey ? decryptSecret(esxiConn!.sshKeyEnc!) : (esxiConn!.sshPassEnc ? decryptSecret(esxiConn!.sshPassEnc) : "")
      if (!secret) return
      const content = isKey ? withTrailingNewline(secret) : secret
      const res = await executeSSH(config.targetConnectionId, nodeIp, `umask 077; cat > ${shellEscape(esxiSecretFile)}`, 30_000, { stdin: content })
      if (!res.success) throw new Error(`Cannot stage the ESXi SSH credentials on the node: ${res.error || "unknown error"}`)
      esxiSecretStaged = true
      removeEsxiSecret = async () => {
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f ${shellEscape(esxiSecretFile)}`).catch(() => undefined)
      }
    }
    await appendLog(jobId, `Testing SSH to Proxmox node ${config.targetNode} (${formatSshEndpoint(nodeIp)})...`)
    const sshTest = await executeSSH(config.targetConnectionId, nodeIp, "echo ok")
    if (!sshTest.success) {
      throw new Error(`SSH to Proxmox node failed: ${sshTest.error}`)
    }
    await appendLog(jobId, "SSH connectivity OK", "success")

    // Ensure the temp base dir exists on the PVE node. When the user picked a custom
    // Temporary Storage path (tempStorage), this also validates it's writable before we
    // start the migration and start writing multi-GB files into it.
    if (tempBase !== '/tmp') {
      const mkdirResult = await executeSSH(config.targetConnectionId, nodeIp,
        `mkdir -p "${tempBase}" && test -w "${tempBase}" && echo OK || echo FAIL`)
      if (!mkdirResult.output?.includes("OK")) {
        throw new Error(`Temp storage "${tempBase}" is not writable on the target Proxmox node. Pick a different path or ensure the directory is writable by the SSH user.`)
      }
    }

    // Check sshpass on PVE node (needed when ESXi auth is password-based, for nested SSH)
    const esxiUsesPassword = esxiConn.sshAuthMethod !== "key" && esxiConn.sshPassEnc && !esxiConn.sshKeyEnc
    if (esxiSshAvailable && esxiUsesPassword) {
      const sshpassCheck = await executeSSH(config.targetConnectionId, nodeIp, "which sshpass")
      if (!sshpassCheck.success || !sshpassCheck.output?.trim()) {
        throw new Error("sshpass is not installed on the Proxmox node. Install it with: apt install sshpass")
      }
      await appendLog(jobId, "sshpass available on PVE node", "success")
    }

    // Determine effective transfer mode
    // "sshfs" requires ESXi SSH and sshfs on PVE node
    // "sshfs_boot" always uses SSHFS
    // "https" uses VMware API (no SSHFS needed)
    // "auto" uses SSHFS when available (required for vSAN — HTTPS can't serve vSAN objects)
    const requestedTransferMode = config.transferMode || "sshfs"
    const hasVsanDisks = vmConfig.disks.some(d => d.datastoreName.toLowerCase().includes('vsan'))
    let useSSHFS = false
    if (isSshfsBoot || requestedTransferMode === "sshfs" || (requestedTransferMode === "auto" && esxiSshAvailable)) {
      if (!esxiSshAvailable) {
        throw new Error("SSHFS transfer mode requires SSH to be configured on the ESXi connection. Please enable SSH in the connection settings.")
      }
      useSSHFS = true
    }
    // vSAN requires SSHFS — HTTPS /folder/ endpoint can't serve vSAN object-backed disks reliably
    if (hasVsanDisks && !useSSHFS) {
      throw new Error(
        `vSAN datastores require SSHFS transfer mode but SSH is not available. ` +
        `Please enable SSH on the ESXi connection and select "SSHFS" or "Auto" transfer mode.`
      )
    }

    // Check sshfs binary on PVE node when SSHFS mode is active
    let sshfsMountPath = ''
    if (useSSHFS) {
      const sshfsCheck = await executeSSH(config.targetConnectionId, nodeIp, "which sshfs")
      if (!sshfsCheck.success || !sshfsCheck.output?.trim()) {
        throw new Error("sshfs is not installed on the Proxmox node. Install it with: apt install sshfs")
      }
      sshfsMountPath = `${tempBase}/proxcenter-sshfs-${jobId}`
      await appendLog(jobId, `Transfer mode: SSHFS (mount ESXi datastore on PVE node)`, "success")
      if (tempBase === '/tmp') {
        await appendLog(jobId, "Using /tmp as temp base — on most Proxmox hosts this is a small tmpfs. If the VM disk is large, pick a custom Temporary Storage in the dialog to avoid filling /tmp.", "warn")
      }
    }
    if (!useSSHFS) {
      await appendLog(jobId, `Transfer mode: HTTPS (download via ESXi API)`, "info")
    }

    // Check the target storages: one status read per storage of the plan, the
    // job default first (it also hosts efidisk0 / tpmstate0), each against the
    // bytes of the disks it receives.
    const neededPerStorage = bytesPerStorage(diskPlan, d => d.capacityBytes)
    for (const storage of coldStorages(config.targetStorage, diskPlan)) {
      const storageStatus = await pveFetch<any>(
        pveConn,
        `/nodes/${encodeURIComponent(config.targetNode)}/storage/${encodeURIComponent(storage)}/status`
      )
      const freeBytes = (storageStatus?.avail || 0)
      const neededBytes = neededPerStorage.get(storage) ?? 0
      await appendLog(jobId, describeStorageSpace(storage, freeBytes, neededBytes))
      const shortfall = storageSpaceShortfall(storage, freeBytes, neededBytes)
      if (shortfall) throw new Error(shortfall)
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── STEP 2: Allocate VMID & Create VM shell on Proxmox ──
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

    const overrides = { hardware: config.hardware, nics: config.nics, networkMap: config.networkMap, macPolicy: config.macPolicy }
    const pveParams = mapEsxiToPveConfig(vmConfig, targetVmid, config.targetStorage, config.networkBridge, config.vlanTag, config.cpuType, overrides)
    const overridesLine = describeOverrides(overrides)
    if (overridesLine) await appendLog(jobId, overridesLine)
    await appendLog(jobId, `Creating VM: ${pveParams.name} (${pveParams.ostype}, ${pveParams.bios}, ${pveParams.scsihw}, ${Object.keys(pveParams.nets).length} NIC(s))...`)

    // Build URLSearchParams for VM creation (without disks — we import them separately)
    const createBody = new URLSearchParams({
      vmid: String(pveParams.vmid),
      name: pveParams.name,
      ostype: pveParams.ostype,
      cores: String(pveParams.cores),
      sockets: String(pveParams.sockets),
      memory: String(pveParams.memory),
      cpu: pveParams.cpu,
      scsihw: pveParams.scsihw,
      bios: pveParams.bios,
      machine: pveParams.machine,
      agent: pveParams.agent,
      serial0: "socket",
    })
    // Every source NIC, net0 to netN (#317).
    for (const [key, value] of Object.entries(pveParams.nets)) createBody.set(key, value)
    if (pveParams.efidisk0) {
      createBody.set("efidisk0", pveParams.efidisk0)
    }
    // Empty TPM 2.0 state for a source with a vTPM (roadmap#1); nextFreeDiskName
    // already numbers the data disks after it.
    if (pveParams.tpmstate0) {
      createBody.set("tpmstate0", pveParams.tpmstate0)
    }

    const createResult = await pveFetch<any>(
      pveConn,
      `/nodes/${encodeURIComponent(config.targetNode)}/qemu`,
      { method: "POST", body: createBody }
    )
    // Set before waiting on the task: PVE accepted the create, so a config may
    // already exist and the cleanup path must know about it even if the task fails.
    vmCreated = true
    if (createResult) {
      await waitForPveTask(pveConn, config.targetNode, String(createResult))
    }
    await appendLog(jobId, `VM ${targetVmid} created on ${config.targetNode}`, "success")
    if (pveParams.tpmstate0) await appendLog(jobId, vtpmCreatedLine(config.targetStorage), "info")

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── STEP 3: Transfer & import disks ──
    await updateJob(jobId, "transferring", { progress: 0 })

    // Import strategy per target storage (#317, lot 2), resolved once per
    // distinct storage of the plan and looked up per disk below. A file-based
    // storage (dir, NFS, CIFS) takes its temp files on the storage itself
    // (plenty of space) and the converted qcow2 is adopted from there; a block
    // storage (LVM, ZFS, RBD) gets a raw volume streamed to directly, no temp files.
    const storageTargets = new Map<string, ColdStorageTarget>()
    for (const storage of coldStorages(config.targetStorage, diskPlan)) {
      const storageConfig = await pveFetch<any>(pveConn, `/storage/${encodeURIComponent(storage)}`)
      const target = coldStorageTarget(storage, storageConfig, targetVmid)
      storageTargets.set(storage, target)
      if (target.isFileBased) {
        await executeSSH(config.targetConnectionId, nodeIp, `mkdir -p ${shellEscape(target.imagesDir)}`)
        storageTempDirs.push(target.imagesDir)
        await appendLog(jobId, `Temp directory: ${target.imagesDir} (on target storage "${storage}")`)
      }
    }
    // The target of kept disk i (vmConfig.disks[i] is diskPlan.kept[i].disk).
    const diskTarget = (i: number): ColdStorageTarget => storageTargets.get(diskPlan.kept[i].storage)!
    // Drive options of kept disk i on `slot` (ui#1331): the operator's choice
    // for that disk, else the job profile, else discard on a thin storage and
    // iothread where the bus supports it.
    const diskDriveOpts = (i: number, slot: string): string => diskDriveOptions({
      slot, storageType: diskTarget(i).type, scsihw: pveParams.scsihw, profile: config.diskOptions, disk: diskPlan.kept[i].options,
    })
    // Temp file prefix of disk i: on its storage when file-based, in the temp base otherwise.
    const diskTmpFile = (i: number): string => `${diskTarget(i).imagesDir || tempBase}/proxcenter-mig-${jobId}-disk${i}`

    // Allocate a raw volume on the block storage of disk i and return the device path
    async function allocateBlockVolume(i: number): Promise<{ volumeId: string, devicePath: string }> {
      const vmConf = await pveFetch<Record<string, any>>(pveConn, `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/config`)
      const volName = nextFreeDiskName(vmConf, allocatedVolumes, targetVmid)
      // Raw allocation, Ceph mapping and cleanup registration all live in
      // allocateAndMapBlockVolume — see it for why the format and the registration
      // order matter (#587).
      return allocateAndMapBlockVolume({
        connectionId: config.targetConnectionId, nodeIp, targetStorage: diskTarget(i).storage,
        targetVmid, volName, sizeKB: Math.ceil(vmConfig.disks[i].capacityBytes / 1024), allocatedVolumes,
        onLog: (message) => appendLog(jobId, message),
      })
    }

    // Attach a pre-allocated block volume to its slot
    async function attachBlockDisk(i: number, volumeId: string) {
      // Slot from the mapper: sata0 for the boot disk of OVMF and Windows guests
      // (#653), IDE and SATA source disks on their own bus, the rest on SCSI.
      const diskSlot = pveParams.diskSlots[i] ?? `scsi${i}`
      const attachBody = new URLSearchParams({ [diskSlot]: `${volumeId}${diskDriveOpts(i, diskSlot)}` })
      try {
        await pveSetVmConfig(pveConn, config.targetNode, targetVmid!, attachBody)
        // Record the attachment so the failure-path cleanup in
        // runMigrationPipeline does NOT pvesm-free this volume: it is
        // now referenced by the VM config and the VM-level DELETE
        // (destroy-unreferenced-disks=1) is the right tool for it.
        const entry = allocatedVolumes.find(v => v.volumeId === volumeId)
        if (entry) entry.attached = true
        await appendLog(jobId, `Disk ${i + 1} attached as ${diskSlot} (${volumeId})`, "success")
      } catch (attachErr: any) {
        await appendLog(jobId, `Warning: Could not auto-attach ${diskSlot}: ${attachErr.message}`, "warn")
      }
    }

    // Post-copy integrity check of one disk (roadmap#1): first, last and N spread
    // regions hashed on the source and on the target, plus `qemu-img check` on a
    // qcow2 target. Runs BEFORE the disk is attached (block) or adopted (file), so
    // a difference throws into the failure path, which destroys the partial VM.
    // Live mode copies a vmkfstools clone that is deleted before this could run,
    // so it is the one mode left unverified, and the log says so.
    async function verifyCopiedDisk(i: number, disk: EsxiDiskInfo, source: RegionSource, target: RegionSource, checkImage?: string) {
      if (isLive) {
        await appendLog(jobId, `Integrity check, Disk ${i + 1}: not available in live mode (the source clone is removed before the check could run)`)
        return
      }
      await verifyDiskIntegrity({
        connectionId: config.targetConnectionId, nodeIp, diskIndex: i, diskLabel: `Disk ${i + 1}`,
        capacityBytes: disk.capacityBytes, source, target,
        ...(checkImage ? { checkImage: { path: checkImage, format: "qcow2" as const } } : {}),
        settings: integrity, fault, log: (m, l) => appendLog(jobId, m, l),
      })
    }

    // The ESXi datastore file of a disk as a region source: HTTPS range requests
    // on the same URL the download used, with the SOAP session cookie.
    function esxiHttpsSource(disk: EsxiDiskInfo): RegionSource {
      return { kind: "https", url: buildVmdkDownloadUrl(esxiUrl, disk), cookie: soapSession!.cookie.replaceAll('"', "") }
    }

    // Helper: stream a disk from ESXi to a pre-allocated block device via HTTPS
    async function streamDiskToBlock(i: number, disk: EsxiDiskInfo, devicePath: string, overrideUrl?: string) {
      const diskSizeGB = (disk.capacityBytes / 1073741824).toFixed(1)
      await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Streaming "${disk.label}" to block device (${diskSizeGB} GB)...`)

      const soapCookie = soapSession!.cookie
      // ESXi returns vmware_soap_session="abc123": the quotes are decorative.
      const safeCookie = soapCookie.replaceAll('"', '')
      const vmdkUrl = overrideUrl || buildVmdkDownloadUrl(esxiUrl, disk)
      await appendLog(jobId, `Download URL: ${vmdkUrl.replace(/\?.*/, '?...')}${overrideUrl ? ' (NFC lease)' : ''}`, "info")

      await updateJob(jobId, "transferring", {
        currentStep: `streaming_disk_${i + 1}`,
        currentDisk: i,
        bytesTransferred: BigInt(0),
        totalBytes: BigInt(disk.capacityBytes),
      })

      const ctrlPrefix = `/tmp/proxcenter-mig-${jobId}-ctrl${i}`
      const pidFile = `${ctrlPrefix}.pid`
      const dlScript = `${ctrlPrefix}.dl.sh`
      const progressFile = `${ctrlPrefix}.progress`
      // curl stderr was previously sent to /dev/null, which left every
      // "Streaming failed: curl/dd exit code N" without the underlying
      // cause (issue #312). Capture it so the failure thrown below can
      // include the real curl message (HTTP code, TLS error, NFC lease
      // expired, RST, ...).
      const stderrFile = `${ctrlPrefix}.stderr`

      // Build streaming script: curl pipes directly to dd on block device.
      // status=progress makes dd write periodic progress to stderr. The cookie
      // and the URL come from the source (datastore and disk names are part
      // of the URL) and are one shell word each, like every path here.
      const streamScript = [
        `curl -sk --fail -b ${shellEscape(safeCookie)} ${shellEscape(vmdkUrl)} 2>${shellEscape(stderrFile)} | dd of=${shellEscape(devicePath)} bs=4M status=progress 2>${shellEscape(progressFile)}`,
        capturePipelineStatus(),
        writePipelineExit(pidFile + ".exit"),
      ].join("\n")
      await executeSSH(config.targetConnectionId, nodeIp, writeScriptCommand(dlScript, streamScript, "DLEOF"))

      const startDl = await executeSSH(config.targetConnectionId, nodeIp,
        detachedScriptCommand(dlScript))
      // The pid leads the copy\'s process group and lands in its stop command: anything but digits is a failed launch, not a pid.
      const pid = parseBackgroundPid(startDl.output)
      if (!startDl.success || !pid) {
        throw new Error(`Failed to start streaming: ${startDl.error || startDl.output}`)
      }
      await executeSSH(config.targetConnectionId, nodeIp, `echo ${pid} > ${shellEscape(pidFile)}`)

      const totalBytes = disk.capacityBytes
      let transferredBytes = 0
      let transferSpeed = ""
      const startTime = Date.now()

      let pollFailures = 0
      while (true) {
        if (isCancelled(jobId)) {
          await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${progressFile}" "${stderrFile}"`)
          throw new Error("Migration cancelled")
        }
        await new Promise(r => setTimeout(r, 3000))

        const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${pidFile}.exit" 2>/dev/null || echo RUNNING`)
        const poll = interpretPollExit(exitCheck)
        if (poll.state === "unknown") {
          pollFailures++
          if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
            await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${progressFile}" "${stderrFile}"`)
            throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
          }
          await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
          continue
        }
        pollFailures = 0
        const isRunning = poll.state === "running"

        // Parse dd progress output: "123456789 bytes (123 MB, ...) copied, ..."
        const progressResult = await executeSSH(config.targetConnectionId, nodeIp,
          `tail -c 200 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | grep -oP '^\\d+' | tail -1 || echo 0`)
        transferredBytes = Number.parseInt(progressResult.output?.trim() || "0", 10) || 0

        const elapsed = (Date.now() - startTime) / 1000
        const speedBps = elapsed > 0 ? transferredBytes / elapsed : 0
        transferSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`

        const diskProgress = totalBytes > 0 ? Math.min(Math.round((transferredBytes / totalBytes) * 100), 99) : 0
        const overallProgress = Math.round((i / vmConfig.disks.length) * 100 + (diskProgress / vmConfig.disks.length))

        await updateJob(jobId, "transferring", {
          bytesTransferred: BigInt(transferredBytes),
          transferSpeed,
          progress: isLive ? Math.round(overallProgress * 0.7) : overallProgress,
        })

        if (!isRunning) {
          const exitCode = poll.state === "exited" ? poll.exitCode : 0
          // Read curl + dd diagnostic files BEFORE removing them so a
          // failure message can quote the actual upstream error. The
          // outer catch in runMigrationPipeline still receives the
          // thrown Error verbatim, so users see the curl/dd reason.
          let curlStderr = ""
          let ddTail = ""
          if (exitCode !== 0) {
            const errCap = await executeSSH(config.targetConnectionId, nodeIp, `cat "${stderrFile}" 2>/dev/null | tr -d '\\000' | tail -c 500`).catch(() => ({ output: "" }))
            curlStderr = (errCap.output || "").trim()
            const ddCap = await executeSSH(config.targetConnectionId, nodeIp, `tail -c 500 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | tail -n 3`).catch(() => ({ output: "" }))
            ddTail = (ddCap.output || "").trim()
          }
          await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${progressFile}" "${stderrFile}"`)
          if (exitCode !== 0) {
            const detail = [
              curlStderr ? `curl: ${curlStderr.replaceAll("\n", " ")}` : "",
              ddTail ? `dd: ${ddTail.replaceAll("\n", " ")}` : "",
            ].filter(Boolean).join(" | ")
            throw new Error(
              `Streaming failed: curl/dd exit code ${exitCode}${detail ? ` (${detail})` : ""}`,
            )
          }
          break
        }
      }

      const elapsed = (Date.now() - startTime) / 1000
      await updateJob(jobId, "transferring", { bytesTransferred: BigInt(transferredBytes), transferSpeed })
      await appendLog(jobId, `Streaming complete: ${(transferredBytes / 1073741824).toFixed(1)} GB in ${elapsed.toFixed(0)}s (${transferSpeed})`, "success")

      // Source bytes straight from the datastore (range requests), target bytes
      // from the still-mapped device (roadmap#1).
      await verifyCopiedDisk(i, disk, esxiHttpsSource(disk), { kind: "raw", path: devicePath })

      // Unmap RBD device if we mapped it
      const allocVol = allocatedVolumes.find(v => v.devicePath === devicePath)
      if (allocVol?.rbdMapped) {
        await executeSSH(config.targetConnectionId, nodeIp, `rbd unmap "${devicePath}" 2>/dev/null`).catch(() => {})
      }
    }

    // Helper: stream a disk from ESXi to a pre-allocated block device via SSH dd pipe
    async function streamDiskViaSshToBlock(i: number, disk: EsxiDiskInfo, devicePath: string, needsClone = false) {
      const diskSizeGB = (disk.capacityBytes / 1073741824).toFixed(1)
      const ctrlPrefix = `/tmp/proxcenter-mig-${jobId}-ctrl${i}`
      const { esxiHost, esxiSshPort, esxiSshUser, setupCmd, sshPrefix, cleanupCmd } = buildEsxiSshPrefix(ctrlPrefix)
      await stageEsxiSecret()

      const flatPath = disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
      const flatVmfsPath = vmfsPath(disk.datastoreName, flatPath)
      const cloneName = `.proxcenter-clone-${jobId}-disk${i}`
      const cloneVmdkPath = vmfsPath(disk.datastoreName, `${cloneName}.vmdk`)
      const cloneFlatPath = vmfsPath(disk.datastoreName, `${cloneName}-flat.vmdk`)

      let downloadPath = flatVmfsPath
      let cloneCreated = false

      if (needsClone) {
        // Clone VMDK on ESXi using vmkfstools (works on locked/running VMDKs after snapshot)
        await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Cloning "${disk.label}" on ESXi via vmkfstools (${diskSizeGB} GB)...`)
        await updateJob(jobId, "transferring", {
          currentStep: `cloning_disk_${i + 1}`,
          currentDisk: i,
          bytesTransferred: BigInt(0),
          totalBytes: BigInt(disk.capacityBytes),
        })

        // Set once vmkfstools is launched: stops it on the node, the clone file
        // is then removed from the ESXi host by the catch below.
        let stopClone: (() => Promise<unknown>) | null = null
        try {
          const descriptorPath = vmfsPath(disk.datastoreName, disk.relativePath)
          const cloneTmpPrefix = `/tmp/proxcenter-mig-${jobId}-clone${i}`
          const { esxiHost: clHost, esxiSshPort: clPort, esxiSshUser: clUser, setupCmd: clSetup, sshPrefix: clSshPrefix, cleanupCmd: clCleanup } = buildEsxiSshPrefix(cloneTmpPrefix)
          await stageEsxiSecret()
          const cloneScript = `${cloneTmpPrefix}.sh`
          const cloneExitFile = `${cloneTmpPrefix}.exit`
          const cloneErrFile = `${cloneTmpPrefix}.stderr`
          const cloneOutFile = `${cloneTmpPrefix}.out`

          const cloneSshCmd = `${esxiSshCommand(clSshPrefix, clPort, clUser, clHost, vmkfstoolsCloneCommand(descriptorPath, cloneVmdkPath))} >${shellEscape(cloneOutFile)} 2>${shellEscape(cloneErrFile)}`

          await executeSSH(config.targetConnectionId, nodeIp,
            `cat > "${cloneScript}" << 'CLEOF'\n${clSetup}\n${cloneSshCmd}\nEXIT_CODE=$?\n${clCleanup}\necho $EXIT_CODE > "${cloneExitFile}"\nCLEOF`
          )

          const startClone = await executeSSH(config.targetConnectionId, nodeIp,
            detachedScriptCommand(cloneScript))
          // The pid leads the clone's process group and lands in its stop command.
          const clonePid = parseBackgroundPid(startClone.output)
          if (!startClone.success || !clonePid) {
            throw new Error(`Failed to start vmkfstools: ${startClone.error || startClone.output}`)
          }
          stopClone = () => executeSSH(config.targetConnectionId, nodeIp,
            `${stopTransferCommand(clonePid)}; rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`).catch(() => {})

          const cloneStartTime = Date.now()
          let pollFailures = 0
          while (true) {
            if (isCancelled(jobId)) throw new Error("Migration cancelled")
            if (Date.now() - cloneStartTime > 3600000) throw new Error("vmkfstools clone timed out (1h)")
            await new Promise(r => setTimeout(r, 5000))

            try {
              const sizeCheck = await executeSSH(config.targetConnectionId, nodeIp,
                `${clSetup} && ${esxiSshCommand(clSshPrefix, clPort, clUser, clHost, fileSizeCommand(cloneFlatPath))} 2>/dev/null`)
              const clonedBytes = Number.parseInt(sizeCheck.output?.trim() || "0", 10) || 0
              if (clonedBytes > 0) {
                const cloneProgress = Math.min(Math.round((clonedBytes / disk.capacityBytes) * 100), 99)
                const elapsed = (Date.now() - cloneStartTime) / 1000
                const speed = elapsed > 0 ? clonedBytes / elapsed : 0
                const speedStr = speed > 1048576 ? `${(speed / 1048576).toFixed(1)} MB/s` : `${(speed / 1024).toFixed(0)} KB/s`
                await updateJob(jobId, "transferring", {
                  currentStep: `cloning_disk_${i + 1}`,
                  bytesTransferred: BigInt(clonedBytes),
                  totalBytes: BigInt(disk.capacityBytes),
                  transferSpeed: `Cloning: ${speedStr}`,
                  progress: Math.round(cloneProgress * 0.3),
                })
              }
            } catch {}

            const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${cloneExitFile}" 2>/dev/null || echo RUNNING`)
            const poll = interpretPollExit(exitCheck)
            if (poll.state === "unknown") {
              pollFailures++
              if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`)
                throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
              }
              await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
              continue
            }
            pollFailures = 0
            if (poll.state === "running") continue

            const exitCode = poll.exitCode
            if (exitCode !== 0) {
              const stderrContent = await executeSSH(config.targetConnectionId, nodeIp, `cat "${cloneErrFile}" 2>/dev/null | head -c 500`)
              const errMsg = stderrContent.output?.trim() || "(no output)"
              await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`)
              throw new Error(`vmkfstools failed (exit ${exitCode}): ${errMsg}`)
            }

            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`)
            break
          }

          cloneCreated = true
          downloadPath = cloneFlatPath
          const cloneTime = Math.round((Date.now() - cloneStartTime) / 1000)
          await appendLog(jobId, `Clone created on ESXi datastore (${cloneTime}s)`, "success")
        } catch (cloneErr: any) {
          // Cancel, timeout, lost node or vmkfstools error: the partial clone is
          // not kept. vmkfstools runs on the ESXi host and goes on cloning once
          // the ssh that started it is gone, so it is stopped there as well
          // before its files are removed (roadmap#217).
          if (stopClone) {
            await stopClone()
            await removeEsxiClone(cloneVmdkPath, cloneFlatPath).catch((e: any) => {
              void appendLog(jobId, `Warning: failed to cleanup ESXi clone: ${e.message}`, "warn")
            })
          }
          throw new Error(`vmkfstools clone failed: ${cloneErr.message}`)
        }
      }

      // Stream via SSH dd → dd of=block device
      await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Streaming "${disk.label}" via SSH to block device (${diskSizeGB} GB)...`)
      await appendLog(jobId, `Source path: ${downloadPath}`, "info")

      await updateJob(jobId, "transferring", {
        currentStep: `streaming_disk_${i + 1}`,
        currentDisk: i,
        bytesTransferred: BigInt(0),
        totalBytes: BigInt(disk.capacityBytes),
      })

      const pidFile = `${ctrlPrefix}.pid`
      const dlScript = `${ctrlPrefix}.dl.sh`
      const progressFile = `${ctrlPrefix}.progress`
      const errFile = `${ctrlPrefix}.stderr`
      const sshCmd = `${esxiSshCommand(sshPrefix, esxiSshPort, esxiSshUser, esxiHost, ddReadCommand(downloadPath))} | dd of=${shellEscape(devicePath)} bs=4M status=progress 2>${shellEscape(progressFile)}`

      await executeSSH(config.targetConnectionId, nodeIp,
        `cat > "${dlScript}" << 'DLEOF'\n${setupCmd}\n${sshCmd}\n${capturePipelineStatus()}\n${cleanupCmd}\n${writePipelineExit(pidFile + ".exit")}\nDLEOF`
      )

      const startDl = await executeSSH(config.targetConnectionId, nodeIp,
        detachedScriptCommand(dlScript))
      // The pid leads the copy\'s process group and lands in its stop command: anything but digits is a failed launch, not a pid.
      const ddPid = parseBackgroundPid(startDl.output)
      if (!startDl.success || !ddPid) {
        if (cloneCreated) await removeEsxiClone(cloneVmdkPath, cloneFlatPath).catch(() => {})
        throw new Error(`Failed to start SSH streaming: ${startDl.error || startDl.output}`)
      }
      await executeSSH(config.targetConnectionId, nodeIp, `echo ${ddPid} > "${pidFile}"`)

      const totalBytes = disk.capacityBytes
      let transferredBytes = 0
      let transferSpeed = ""
      const startTime = Date.now()

      try {
        let pollFailures = 0
        while (true) {
          if (isCancelled(jobId)) {
            await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(ddPid)}; rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${progressFile}" "${ctrlPrefix}.esxi-key" "${errFile}"`)
            throw new Error("Migration cancelled")
          }
          await new Promise(r => setTimeout(r, 3000))

          const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${pidFile}.exit" 2>/dev/null || echo RUNNING`)
          const poll = interpretPollExit(exitCheck)
          if (poll.state === "unknown") {
            pollFailures++
            if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
              await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(ddPid)}; rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${progressFile}" "${ctrlPrefix}.esxi-key" "${errFile}"`)
              throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
            }
            await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
            continue
          }
          pollFailures = 0
          const isRunning = poll.state === "running"

          // Parse dd progress output
          const progressResult = await executeSSH(config.targetConnectionId, nodeIp,
            `tail -c 200 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | grep -oP '^\\d+' | tail -1 || echo 0`)
          transferredBytes = Number.parseInt(progressResult.output?.trim() || "0", 10) || 0

          const elapsed = (Date.now() - startTime) / 1000
          const speedBps = elapsed > 0 ? transferredBytes / elapsed : 0
          transferSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`

          const diskProgress = totalBytes > 0 ? Math.min(Math.round((transferredBytes / totalBytes) * 100), 99) : 0
          const overallProgress = Math.round((i / vmConfig.disks.length) * 100 + (diskProgress / vmConfig.disks.length))

          await updateJob(jobId, "transferring", {
            bytesTransferred: BigInt(transferredBytes),
            transferSpeed,
            progress: Math.round(overallProgress * 0.7),
          })

          if (!isRunning) {
            const exitCode = poll.state === "exited" ? poll.exitCode : 0
            const elapsed = (Date.now() - startTime) / 1000

            if (exitCode !== 0) {
              // Check if data was mostly transferred despite non-zero exit (SSH warnings)
              // For block devices, we can't easily check size — trust the dd progress
              if (transferredBytes >= Math.floor(disk.capacityBytes * 0.9)) {
                await appendLog(jobId, `SSH exited with code ${exitCode} but transfer looks complete (${(transferredBytes / 1073741824).toFixed(1)} GB) — continuing`, "warn")
              } else {
                await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${progressFile}" "${ctrlPrefix}.esxi-key" "${errFile}"`)
                throw new Error(`SSH streaming failed (exit ${exitCode})`)
              }
            }

            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${progressFile}" "${ctrlPrefix}.esxi-key" "${errFile}"`)
            break
          }
        }
      } finally {
        if (cloneCreated) {
          await removeEsxiClone(cloneVmdkPath, cloneFlatPath).catch((e) => {
            void appendLog(jobId, `Warning: failed to cleanup ESXi clone: ${e.message}`, "warn")
          })
        }
      }

      await updateJob(jobId, "transferring", { bytesTransferred: BigInt(transferredBytes), transferSpeed })
      await appendLog(jobId, `SSH streaming complete: ${(transferredBytes / 1073741824).toFixed(1)} GB in ${((Date.now() - startTime) / 1000).toFixed(0)}s (${transferSpeed})`, "success")

      // Unmap RBD device if we mapped it
      const allocVol = allocatedVolumes.find(v => v.devicePath === devicePath)
      if (allocVol?.rbdMapped) {
        await executeSSH(config.targetConnectionId, nodeIp, `rbd unmap "${devicePath}" 2>/dev/null`).catch(() => {})
      }
    }

    // Helper: download a single disk from ESXi via curl on PVE node
    // overrideUrl: used by NFC lease in live mode (datastore browser returns 500 when snapshot active)
    async function downloadDisk(i: number, disk: EsxiDiskInfo, overrideUrl?: string) {
      const diskSizeGB = (disk.capacityBytes / 1073741824).toFixed(1)
      await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Downloading "${disk.label}" (${diskSizeGB} GB, ${disk.thinProvisioned ? "thin" : "thick"})...`)

      const tmpFile = diskTmpFile(i)
      const soapCookie = soapSession!.cookie

      // Strip double quotes from cookie value to avoid shell quoting issues
      // ESXi returns: vmware_soap_session="abc123" — quotes are decorative, not required
      const safeCookie = soapCookie.replaceAll('"', '')
      const vmdkUrl = overrideUrl || buildVmdkDownloadUrl(esxiUrl, disk)
      await appendLog(jobId, `Download URL: ${vmdkUrl.replace(/\?.*/, '?...')}${overrideUrl ? ' (NFC lease)' : ''}`, "info")

      await updateJob(jobId, "transferring", {
        currentStep: `downloading_disk_${i + 1}`,
        currentDisk: i,
        bytesTransferred: BigInt(0),
        totalBytes: BigInt(disk.capacityBytes),
      })

      const pidFile = `${tmpFile}.pid`
      const statsFile = `${tmpFile}.stats`
      const dlScript = `${tmpFile}.dl.sh`
      // The download runs from a script written through a quoted heredoc; the
      // cookie and the URL come from the source (datastore and disk names are
      // part of the URL) and are one shell word each, like every path here.
      // Note: no -f flag, the HTTP code and the file size are checked after the download.
      const downloadScript = [
        `curl -sk -b ${shellEscape(safeCookie)} -o ${shellEscape(`${tmpFile}.vmdk`)} -w ${shellEscape('{"speed":%{speed_download},"size":%{size_download},"time":%{time_total},"http_code":%{http_code}}')} ${shellEscape(vmdkUrl)} > ${shellEscape(statsFile)} 2>&1`,
        `echo $? > ${shellEscape(`${pidFile}.exit`)}`,
      ].join("\n")
      await executeSSH(config.targetConnectionId, nodeIp, writeScriptCommand(dlScript, downloadScript, "DLEOF"))
      const startDl = await executeSSH(
        config.targetConnectionId, nodeIp,
        detachedScriptCommand(dlScript)
      )
      // The pid leads the copy\'s process group and lands in its stop command: anything but digits is a failed launch, not a pid.
      const curlPid = parseBackgroundPid(startDl.output)
      if (!startDl.success || !curlPid) {
        throw new Error(`Failed to start download: ${startDl.error || startDl.output}`)
      }
      await executeSSH(config.targetConnectionId, nodeIp, `echo ${curlPid} > ${shellEscape(pidFile)}`)

      const totalBytes = disk.capacityBytes
      let downloadedBytes = 0
      let downloadSpeed = ""
      let downloadTime = 0
      const startTime = Date.now()

      let pollFailures = 0
      while (true) {
        if (isCancelled(jobId)) {
          await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(curlPid)}; rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${statsFile}" "${dlScript}"`)
          throw new Error("Migration cancelled")
        }

        await new Promise(r => setTimeout(r, 3000))

        const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${pidFile}.exit" 2>/dev/null || echo RUNNING`)
        const poll = interpretPollExit(exitCheck)
        if (poll.state === "unknown") {
          pollFailures++
          if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
            await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(curlPid)}; rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${statsFile}" "${dlScript}"`)
            throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
          }
          await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
          continue
        }
        pollFailures = 0
        const isRunning = poll.state === "running"

        const sizeResult = await executeSSH(config.targetConnectionId, nodeIp, `stat -c %s "${tmpFile}.vmdk" 2>/dev/null || echo 0`)
        const currentSize = Number.parseInt(sizeResult.output?.trim() || "0", 10) || 0
        downloadedBytes = currentSize

        const elapsed = (Date.now() - startTime) / 1000
        const speedBps = elapsed > 0 ? currentSize / elapsed : 0
        downloadSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`

        const diskProgress = totalBytes > 0 ? Math.min(Math.round((currentSize / totalBytes) * 100), 99) : 0
        const overallProgress = Math.round((i / vmConfig.disks.length) * 100 + (diskProgress / vmConfig.disks.length))

        await updateJob(jobId, "transferring", {
          bytesTransferred: BigInt(currentSize),
          transferSpeed: downloadSpeed,
          progress: isLive ? Math.round(overallProgress * 0.7) : overallProgress,
        })

        if (!isRunning) {
          const exitCode = poll.state === "exited" ? poll.exitCode : 0
          if (exitCode !== 0) {
            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${statsFile}" "${dlScript}"`)
            throw new Error(`Download failed: curl exit code ${exitCode}`)
          }

          const statsContent = await executeSSH(config.targetConnectionId, nodeIp, `cat "${statsFile}" 2>/dev/null`)
          const curlStats = statsContent.output?.match(/\{[^{}]+\}/)
          let httpCode = 0
          if (curlStats) {
            try {
              const stats = JSON.parse(curlStats[0])
              downloadedBytes = stats.size || currentSize
              downloadSpeed = stats.speed > 1048576 ? `${(stats.speed / 1048576).toFixed(1)} MB/s` : `${(stats.speed / 1024).toFixed(0)} KB/s`
              downloadTime = stats.time || elapsed
              httpCode = stats.http_code || 0
            } catch {}
          } else {
            downloadTime = elapsed
          }

          // Validate HTTP status code
          if (httpCode >= 400 || httpCode === 0) {
            // Read first bytes of the downloaded file to see error content
            const errorPreview = await executeSSH(config.targetConnectionId, nodeIp, `head -c 500 "${tmpFile}.vmdk" 2>/dev/null | tr '\\n' ' '`)
            const preview = errorPreview.output?.trim().substring(0, 200) || "(empty)"
            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${statsFile}" "${dlScript}"`)
            throw new Error(`Download failed: HTTP ${httpCode} from ESXi. Response: ${preview}`)
          }

          // Validate downloaded file size (must be at least 1 MB for any real disk)
          const fileSizeCheck = await executeSSH(config.targetConnectionId, nodeIp, `stat -c %s "${tmpFile}.vmdk" 2>/dev/null || echo 0`)
          const actualSize = Number.parseInt(fileSizeCheck.output?.trim() || "0", 10)
          if (actualSize < 1048576) {
            const errorPreview = await executeSSH(config.targetConnectionId, nodeIp, `head -c 500 "${tmpFile}.vmdk" 2>/dev/null | tr '\\n' ' '`)
            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${statsFile}" "${dlScript}"`)
            throw new Error(`Download produced a ${actualSize}-byte file (expected ~${diskSizeGB} GB, HTTP ${httpCode}). Content: ${errorPreview.output?.trim().substring(0, 200)}`)
          }

          await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${pidFile}" "${pidFile}.exit" "${statsFile}" "${dlScript}"`)
          break
        }
      }

      await updateJob(jobId, "transferring", {
        bytesTransferred: BigInt(downloadedBytes),
        transferSpeed: downloadSpeed,
      })
      await appendLog(jobId, `Download complete: ${(downloadedBytes / 1073741824).toFixed(1)} GB in ${downloadTime.toFixed(0)}s (${downloadSpeed})`, "success")
    }

    // Helper: build ESXi SSH prefix (sshpass + legacy algorithms for ESXi BusyBox SSH)
    // Returns { setupCmd, sshPrefix, cleanupCmd } to be used in shell scripts on PVE node
    function buildEsxiSshPrefix(_tmpPrefix: string) {
      const esxiHost = esxiSshHost(esxiUrl)
      const esxiSshPort = esxiConn.sshPort || 22
      const esxiSshUser = esxiConn.sshUser || "root"
      const esxiPass = esxiConn.sshPassEnc ? decryptSecret(esxiConn.sshPassEnc) : ""
      const esxiSshOpts = `${esxiStrictSshOptions(esxiKnownHostsFile)} -o LogLevel=ERROR -o ConnectTimeout=15 -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PreferredAuthentications=keyboard-interactive,password`

      // The key or password is read from the job's secret file, staged once
      // through stdin (stageEsxiSecret): written into a command or a script
      // it would land in the node's sudo log, in ps and in /tmp.
      let setupCmd = ""
      let sshPrefix = ""
      const cleanupCmd = ""

      if (esxiConn.sshAuthMethod === "key" && esxiConn.sshKeyEnc) {
        setupCmd = "true"
        sshPrefix = `ssh ${esxiSshOpts} -i ${shellEscape(esxiSecretFile)}`
      } else if (esxiPass) {
        setupCmd = `export SSHPASS="$(cat ${shellEscape(esxiSecretFile)})"`
        sshPrefix = `sshpass -e ssh ${esxiSshOpts}`
      }

      return { esxiHost, esxiSshPort, esxiSshUser, esxiSshOpts, setupCmd, sshPrefix, cleanupCmd }
    }

    // Remove a clone this job made on an ESXi datastore, complete or cut short:
    // the vmkfstools still writing it or the dd still reading it is stopped
    // first (roadmap#217); a clone cut short may lack a usable descriptor, so
    // its two files then go by name.
    async function removeEsxiClone(cloneVmdkPath: string, cloneFlatPath: string): Promise<void> {
      await executeOnEsxi(
        `${esxiStopCloneWorkersCommand(jobId)}; ${vmkfstoolsDeleteCommand(cloneVmdkPath)} 2>/dev/null || rm -f ${shellEscape(cloneVmdkPath)} ${shellEscape(cloneFlatPath)}`,
        { cleanup: true },
      )
    }

    // Helper: execute a command on ESXi via SSH from PVE node (background + polling, no timeout issues).
    // `cleanup`: the command undoes this job's work (a clone removal) and must
    // also run once the job is cancelled; it is not stopped by the cancel, and
    // gets a bounded wait instead of the hour a clone may take.
    async function executeOnEsxi(command: string, opts: { cleanup?: boolean, timeoutMs?: number } = {}): Promise<string> {
      const cleanup = opts.cleanup === true
      const timeoutMs = opts.timeoutMs ?? (cleanup ? ESXI_CLEANUP_TIMEOUT_MS : 3600000)
      const tmpPrefix = `/tmp/proxcenter-mig-${jobId}-esxi${cleanup ? "clean" : "cmd"}`
      const { esxiHost, esxiSshPort, esxiSshUser, setupCmd, sshPrefix, cleanupCmd } = buildEsxiSshPrefix(tmpPrefix)
      await stageEsxiSecret()
      const script = `${tmpPrefix}.sh`
      const outFile = `${tmpPrefix}.out`
      const errFile = `${tmpPrefix}.stderr`
      const exitFile = `${tmpPrefix}.exit`

      const sshCmd = `${esxiSshCommand(sshPrefix, esxiSshPort, esxiSshUser, esxiHost, command)} >${shellEscape(outFile)} 2>${shellEscape(errFile)}`

      await executeSSH(config.targetConnectionId, nodeIp,
        `cat > "${script}" << 'ESXIEOF'\n${setupCmd}\n${sshCmd}\nEXIT_CODE=$?\n${cleanupCmd}\necho $EXIT_CODE > "${exitFile}"\nESXIEOF`
      )

      // Run in background
      const startResult = await executeSSH(config.targetConnectionId, nodeIp,
        detachedScriptCommand(script)
      )
      const pid = parseBackgroundPid(startResult.output)
      if (!startResult.success || !pid) {
        throw new Error(`Failed to start ESXi command: ${startResult.error || startResult.output}`)
      }

      // Poll for completion
      const startTime = Date.now()
      let pollFailures = 0
      while (true) {
        if (!cleanup && isCancelled(jobId)) {
          await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${script}" "${outFile}" "${errFile}" "${exitFile}" "${tmpPrefix}.esxi-key"`)
          throw new Error("Migration cancelled")
        }
        if (Date.now() - startTime > timeoutMs) {
          await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${script}" "${outFile}" "${errFile}" "${exitFile}" "${tmpPrefix}.esxi-key"`)
          throw new Error(`ESXi command timed out after ${Math.round(timeoutMs / 60000)}m`)
        }

        await new Promise(r => setTimeout(r, 3000))

        const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${exitFile}" 2>/dev/null || echo RUNNING`)
        const poll = interpretPollExit(exitCheck)
        if (poll.state === "unknown") {
          pollFailures++
          if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
            await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${script}" "${outFile}" "${errFile}" "${exitFile}" "${tmpPrefix}.esxi-key"`)
            throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
          }
          await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
          continue
        }
        pollFailures = 0
        if (poll.state === "running") continue

        const exitCode = poll.exitCode
        const outputContent = await executeSSH(config.targetConnectionId, nodeIp, `cat "${outFile}" 2>/dev/null`)
        const output = outputContent.output?.trim() || ""

        if (exitCode !== 0) {
          const stderrContent = await executeSSH(config.targetConnectionId, nodeIp, `cat "${errFile}" 2>/dev/null | head -c 500`)
          await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${script}" "${outFile}" "${errFile}" "${exitFile}" "${tmpPrefix}.esxi-key"`)
          const hostKeyRefusal = esxiHostKeyFailure(`${esxiHost}:${esxiSshPort}`, stderrContent.output)
          if (hostKeyRefusal) throw new Error(hostKeyRefusal)
          const errMsg = stderrContent.output?.trim() || output
          throw new Error(`ESXi command failed (exit ${exitCode}): ${errMsg}`)
        }

        await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${script}" "${outFile}" "${errFile}" "${exitFile}" "${tmpPrefix}.esxi-key"`)
        return output
      }
    }

    // ── SSHFS helpers ──
    // Mount ESXi datastore on PVE node via SSHFS (SSH filesystem)
    // Works with VMFS, NFS, vSAN — anything accessible under /vmfs/volumes/ on ESXi
    async function mountSshfs(datastoreName: string): Promise<string> {
      await ensureEsxiHostTrust()
      const { esxiHost, esxiSshPort, esxiSshUser } = buildEsxiSshPrefix(`/tmp/proxcenter-sshfs-${jobId}`)
      const esxiPass = esxiConn.sshPassEnc ? decryptSecret(esxiConn.sshPassEnc) : ""
      const esxiKey = (esxiConn.sshAuthMethod === "key" && esxiConn.sshKeyEnc) ? decryptSecret(esxiConn.sshKeyEnc) : ""
      const mountPath = sshfsMountPath

      // Ensure fuse allows other users (needed for qemu-img/qm to access mounted files)
      await executeSSH(config.targetConnectionId, nodeIp,
        `grep -q '^user_allow_other' /etc/fuse.conf 2>/dev/null || ` +
        `sed -i 's/^#user_allow_other/user_allow_other/' /etc/fuse.conf 2>/dev/null || ` +
        `echo 'user_allow_other' >> /etc/fuse.conf`
      )

      // SSHFS options — FUSE3 compatible (sshfs 3.x on Debian Trixie/PVE 9)
      // Note: big_writes, large_read, kernel_cache are FUSE2-only and removed in FUSE3
      // ssh_command must be quoted to avoid comma conflicts with sshfs -o parser
      const sshfsBaseOpts = `${esxiStrictSshfsOptions(esxiKnownHostsFile)},allow_other,reconnect,ServerAliveInterval=15,ServerAliveCountMax=3,cache=yes,max_read=1048576,entry_timeout=3600,negative_timeout=3600,attr_timeout=3600`

      // ESXi SSH legacy algorithms — passed via ssh_command to avoid comma parsing issues
      // We write a wrapper script so sshfs ssh_command= points to it (no comma escaping needed)
      const sshWrapperPath = `${mountPath}.ssh-wrapper.sh`
      const sshWrapperContent = `#!/bin/sh\nexec ssh -p ${esxiSshPort} ${esxiStrictSshOptions(esxiKnownHostsFile)} -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519,ecdsa-sha2-nistp256 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PreferredAuthentications=keyboard-interactive,password -o Compression=no -o Ciphers=aes128-gcm@openssh.com,aes128-ctr,aes256-ctr -o TCPKeepAlive=yes -o IPQoS=throughput "$@"`

      // Resolve datastore symlink on ESXi — SFTP doesn't follow symlinks for mount root
      // /vmfs/volumes/Datastore is a symlink to /vmfs/volumes/<UUID>, we need the real path
      let remotePath = `/vmfs/volumes/${datastoreName}`
      const { esxiHost: resolveHost, esxiSshPort: resolvePort, esxiSshUser: resolveUser, setupCmd: resolveSetup, sshPrefix: resolveSshPrefix, cleanupCmd: resolveCleanup } = buildEsxiSshPrefix(`/tmp/proxcenter-sshfs-resolve-${jobId}`)
      await stageEsxiSecret()
      const resolveCmd = `${resolveSetup ? resolveSetup + ' && ' : ''}${esxiSshCommand(resolveSshPrefix, resolvePort, resolveUser, resolveHost, readlinkCommand(remotePath))} 2>/dev/null${resolveCleanup ? ' ; ' + resolveCleanup : ''}`
      const resolveResult = await executeSSH(config.targetConnectionId, nodeIp, resolveCmd)
      if (resolveResult.success && resolveResult.output?.trim().startsWith("/vmfs/")) {
        remotePath = resolveResult.output.trim()
        await appendLog(jobId, `Resolved datastore path: ${datastoreName} -> ${remotePath}`, "info")
      } else {
        // readlink failed — try fallback: ls -la to parse symlink target
        await appendLog(jobId, `readlink failed for ${datastoreName}, trying ls -la fallback...`, "warn")
        const fallbackCmd = `${resolveSetup ? resolveSetup + ' && ' : ''}${esxiSshCommand(resolveSshPrefix, resolvePort, resolveUser, resolveHost, listDirCommand(remotePath))} 2>/dev/null${resolveCleanup ? ' ; ' + resolveCleanup : ''}`
        const fallbackResult = await executeSSH(config.targetConnectionId, nodeIp, fallbackCmd)
        // ls -la on a symlink: lrwxrwxrwx ... 3Par_DMZ1 -> 6508540b-49183378-c5fe-bc97e1ab7c50
        const arrowMatch = fallbackResult.output?.match(/->\s*(\S+)/)
        if (arrowMatch?.[1]) {
          const resolvedUuid = arrowMatch[1]
          remotePath = resolvedUuid.startsWith("/") ? resolvedUuid : `/vmfs/volumes/${resolvedUuid}`
          await appendLog(jobId, `Resolved datastore via ls fallback: ${datastoreName} -> ${remotePath}`, "info")
        } else {
          // SFTP cannot follow symlinks — this will likely fail, warn clearly
          await appendLog(jobId, `Could not resolve datastore symlink for "${datastoreName}". SSHFS/SFTP cannot follow symlinks — mount will likely fail. If it does, check SSH connectivity from the Proxmox node to the ESXi host.`, "error")
        }
      }
      let mounted = false
      const mountErrors: string[] = []
      // Every attempt's full output, for a host key refusal (sshfs reports it
      // on its output while the error only carries the exit code).
      const mountOutputs: string[] = []

      if (esxiKey) {
        // Key-based auth
        const keyFile = `${mountPath}.esxi-key`
        await executeSSH(config.targetConnectionId, nodeIp,
          `umask 077; cat > ${shellEscape(keyFile)}`, 30_000, { stdin: withTrailingNewline(esxiKey) }
        )
        const sshWrapperKey = `#!/bin/sh\nexec ssh -p ${esxiSshPort} -i ${keyFile} -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 ${esxiStrictSshOptions(esxiKnownHostsFile)} -o Compression=no "$@"`
        await executeSSH(config.targetConnectionId, nodeIp,
          `cat > "${sshWrapperPath}" << 'SSHEOF'\n${sshWrapperKey}\nSSHEOF\nchmod +x "${sshWrapperPath}"`
        )
        // Try with perf options
        const mountCmd = sshfsMountCommand({ mountPath, options: `${sshfsBaseOpts},ssh_command=${sshWrapperPath}`, user: esxiSshUser, host: esxiHost, remotePath })
        const rc = await executeSSH(config.targetConnectionId, nodeIp, mountCmd)
        if (rc.success) mounted = true
        else { mountOutputs.push(String(rc.output ?? '')); mountErrors.push(`attempt 1 (key+perf): ${(rc.error || rc.output || '').toString().trim().slice(0, 300)}`) }
        if (!mounted) {
          // Fallback: minimal
          const mountCmd2 = sshfsMountCommand({ mountPath, options: `${esxiStrictSshfsOptions(esxiKnownHostsFile)},allow_other,reconnect,ssh_command=${sshWrapperPath}`, user: esxiSshUser, host: esxiHost, remotePath })
          const rc2 = await executeSSH(config.targetConnectionId, nodeIp, mountCmd2)
          if (rc2.success) mounted = true
          else { mountOutputs.push(String(rc2.output ?? '')); mountErrors.push(`attempt 2 (key+minimal): ${(rc2.error || rc2.output || '').toString().trim().slice(0, 300)}`) }
        }
      } else if (esxiPass) {
        // Password-based auth via password_stdin + ssh wrapper script
        await executeSSH(config.targetConnectionId, nodeIp,
          `cat > "${sshWrapperPath}" << 'SSHEOF'\n${sshWrapperContent}\nSSHEOF\nchmod +x "${sshWrapperPath}"`
        )
        // Try with perf options + algo wrapper
        const mountCmd = sshfsMountCommand({ mountPath, options: `password_stdin,${sshfsBaseOpts},ssh_command=${sshWrapperPath}`, user: esxiSshUser, host: esxiHost, remotePath })
        const rc = await executeSSH(config.targetConnectionId, nodeIp, mountCmd, undefined, { stdin: esxiPass })
        if (rc.success) mounted = true
        else { mountOutputs.push(String(rc.output ?? '')); mountErrors.push(`attempt 1 (perf+algo): ${(rc.error || rc.output || '').toString().trim().slice(0, 300)}`) }
        if (!mounted) {
          // Fallback: no algo wrapper (let ssh negotiate)
          const mountCmd2 = sshfsMountCommand({ mountPath, options: `password_stdin,${esxiStrictSshfsOptions(esxiKnownHostsFile)},allow_other,reconnect,ServerAliveInterval=15,cache=yes,entry_timeout=3600,attr_timeout=3600`, user: esxiSshUser, host: esxiHost, remotePath })
          const rc2 = await executeSSH(config.targetConnectionId, nodeIp, mountCmd2, undefined, { stdin: esxiPass })
          if (rc2.success) mounted = true
          else { mountOutputs.push(String(rc2.output ?? '')); mountErrors.push(`attempt 2 (negotiate): ${(rc2.error || rc2.output || '').toString().trim().slice(0, 300)}`) }
        }
        if (!mounted) {
          // Fallback: absolute minimal
          const mountCmd3 = sshfsMountCommand({ mountPath, options: `password_stdin,${esxiStrictSshfsOptions(esxiKnownHostsFile)},allow_other,reconnect,cache=yes`, user: esxiSshUser, host: esxiHost, remotePath })
          const rc3 = await executeSSH(config.targetConnectionId, nodeIp, mountCmd3, undefined, { stdin: esxiPass })
          if (rc3.success) mounted = true
          else { mountOutputs.push(String(rc3.output ?? '')); mountErrors.push(`attempt 3 (minimal): ${(rc3.error || rc3.output || '').toString().trim().slice(0, 300)}`) }
        }
      }

      if (!mounted) {
        // Cleanup wrapper script
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${sshWrapperPath}" "${mountPath}.esxi-key"`).catch(() => {})
        // Surface the actual SSH/sshfs error so the user can diagnose. Common causes:
        //   - "Connection refused": SSH not enabled on the ESXi (vSphere -> Configure -> Services -> SSH)
        //   - "Permission denied": wrong password, or root login disabled
        //   - "subsystem request failed" / "Connection reset": SFTP subsystem disabled on ESXi
        //   - "no matching host key type": ESXi's old SSH algos need the wrapper (already attempted)
        const hostKeyRefusal = esxiHostKeyFailure(`${esxiHost}:${esxiSshPort}`, ...mountOutputs)
        if (hostKeyRefusal) throw new Error(hostKeyRefusal)
        const errSummary = mountErrors.length
          ? mountErrors.join(" | ")
          : "no SSH/sshfs output captured (check authentication method and ESXi SSH availability)"
        throw new Error(
          `Failed to mount ESXi datastore via SSHFS on ${esxiHost}:${esxiSshPort}. ` +
          `Underlying errors: ${errSummary}. ` +
          `Verify: (1) SSH enabled on ESXi (vSphere Client > Configure > Services > SSH > Start), ` +
          `(2) credentials valid (try 'ssh ${esxiSshUser}@${esxiHost}' from the Proxmox node), ` +
          `(3) SFTP subsystem available on ESXi (try 'sftp ${esxiSshUser}@${esxiHost}').`
        )
      }

      // Verify mount by listing files
      const verifyResult = await executeSSH(config.targetConnectionId, nodeIp, `ls "${mountPath}/" | head -5`)
      if (!verifyResult.success || !verifyResult.output?.trim()) {
        await unmountSshfs()
        throw new Error("SSHFS mount succeeded but datastore appears empty. Check ESXi SSH access and datastore name.")
      }

      await appendLog(jobId, `SSHFS mounted: ${esxiHost}:${remotePath} → ${mountPath}`, "success")
      return mountPath
    }

    // Unmount SSHFS and cleanup
    async function unmountSshfs() {
      if (!sshfsMountPath) return
      try {
        await executeSSH(config.targetConnectionId, nodeIp, `fusermount -uz "${sshfsMountPath}" 2>/dev/null; rmdir "${sshfsMountPath}" 2>/dev/null; rm -f "${sshfsMountPath}.esxi-key" "${sshfsMountPath}.ssh-wrapper.sh" 2>/dev/null`)
      } catch {
        // Best effort cleanup
      }
    }

    // Transfer disk via SSHFS for file-based storage (qemu-img convert from mounted VMDK)
    async function transferDiskViaSshfs(i: number, disk: EsxiDiskInfo) {
      const diskSizeGB = (disk.capacityBytes / 1073741824).toFixed(1)
      await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Converting "${disk.label}" via SSHFS (${diskSizeGB} GB)...`)

      // The flat VMDK is the raw data file; the descriptor .vmdk is a small text file
      // qemu-img needs the flat file for direct raw access
      const flatPath = disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
      const sshfsDiskPath = `${sshfsMountPath}/${flatPath}`
      const tmpFile = diskTmpFile(i)

      // Verify the disk file is accessible via SSHFS
      const checkFile = await executeSSH(config.targetConnectionId, nodeIp, fileExistsCommand(sshfsDiskPath))
      if (checkFile.output?.trim() !== "EXISTS") {
        // -flat.vmdk not found (common on vSAN where data is object-backed)
        // Fall back to VMDK descriptor - qemu-img -f vmdk can read it and follow references
        const altPath = `${sshfsMountPath}/${disk.relativePath}`
        const checkAlt = await executeSSH(config.targetConnectionId, nodeIp, fileExistsCommand(altPath))
        if (checkAlt.output?.trim() === "EXISTS") {
          await appendLog(jobId, `Using VMDK descriptor (vSAN/object storage): qemu-img will read via descriptor`, "info")
          return await sshfsConvertAndImport(i, disk, altPath, tmpFile, "vmdk")
        }
        throw new Error(`Disk file not found via SSHFS: ${sshfsDiskPath} (also tried descriptor: ${altPath})`)
      }

      await sshfsConvertAndImport(i, disk, sshfsDiskPath, tmpFile, "raw")
    }

    // Core convert+import from an SSHFS path for file-based storage
    // inputFormat: "raw" for flat VMDKs (direct raw data), "vmdk" for VMDK descriptors (vSAN/object storage)
    async function sshfsConvertAndImport(i: number, disk: EsxiDiskInfo, sourcePath: string, tmpFile: string, inputFormat: "raw" | "vmdk" = "raw") {
      const diskSizeGB = (disk.capacityBytes / 1073741824).toFixed(1)
      // Slot from the mapper (IDE and SATA source disks keep their bus).
      const diskSlot = pveParams.diskSlots[i] ?? `scsi${i}`
      // Format and images directory of THIS disk's storage, and its drive options.
      const { storage: diskStorage, importFormat, imagesDir } = diskTarget(i)
      const driveOpts = diskDriveOpts(i, diskSlot)

      await updateJob(jobId, "transferring", {
        currentStep: `converting_disk_${i + 1}`,
        currentDisk: i,
        bytesTransferred: BigInt(0),
        totalBytes: BigInt(disk.capacityBytes),
      })

      // Convert directly from SSHFS mount to target format
      // qemu-img reads from SSHFS (FUSE) and writes locally — no intermediate download needed
      const ctrlPrefix = `/tmp/proxcenter-mig-${jobId}-sshfs${i}`
      const progressFile = `${ctrlPrefix}.progress`
      const pidFile = `${ctrlPrefix}.pid`
      const exitFile = `${ctrlPrefix}.exit`
      const convertScript = `${ctrlPrefix}.sh`
      const outputFile = `${tmpFile}.${importFormat}`

      // Use qemu-img convert with progress output
      // inputFormat=vmdk: reads VMDK descriptor and follows references (required for vSAN)
      // inputFormat=raw: reads flat VMDK as raw data (standard VMFS)
      await executeSSH(config.targetConnectionId, nodeIp,
        writeScriptCommand(convertScript, qemuImgConvertScript({ inputFormat, outputFormat: importFormat, sourcePath, outputPath: outputFile, progressFile, exitFile }), "CONVEOF")
      )

      const startConvert = await executeSSH(config.targetConnectionId, nodeIp,
        detachedScriptCommand(convertScript))
      const pid = parseBackgroundPid(startConvert.output)
      if (!startConvert.success || !pid) {
        throw new Error(`Failed to start qemu-img convert: ${startConvert.error || startConvert.output}`)
      }
      await executeSSH(config.targetConnectionId, nodeIp, `echo ${pid} > "${pidFile}"`)

      const startTime = Date.now()
      let pollFailures = 0
      while (true) {
        if (isCancelled(jobId)) {
          await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${convertScript}" "${pidFile}" "${exitFile}" "${progressFile}" "${outputFile}"`)
          throw new Error("Migration cancelled")
        }
        await new Promise(r => setTimeout(r, 3000))

        // Parse qemu-img progress: outputs lines like "(12.34/100%)"
        const progressResult = await executeSSH(config.targetConnectionId, nodeIp,
          `tail -c 100 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | grep -oP '[\\d.]+(?=/100%)' | tail -1 || echo 0`)
        const pct = Number.parseFloat(progressResult.output?.trim() || "0") || 0
        const estimatedBytes = Math.round((pct / 100) * disk.capacityBytes)

        const elapsed = (Date.now() - startTime) / 1000
        const speedBps = elapsed > 0 ? estimatedBytes / elapsed : 0
        const transferSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`

        const diskProgress = Math.min(Math.round(pct), 99)
        const overallProgress = Math.round((i / vmConfig.disks.length) * 100 + (diskProgress / vmConfig.disks.length))

        await updateJob(jobId, "transferring", {
          bytesTransferred: BigInt(estimatedBytes),
          transferSpeed: `SSHFS: ${transferSpeed}`,
          progress: isLive ? Math.round(overallProgress * 0.7) : overallProgress,
        })

        const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${exitFile}" 2>/dev/null || echo RUNNING`)
        const poll = interpretPollExit(exitCheck)
        if (poll.state === "unknown") {
          pollFailures++
          if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
            await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${convertScript}" "${pidFile}" "${exitFile}" "${progressFile}" "${outputFile}"`)
            throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
          }
          await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
          continue
        }
        pollFailures = 0
        if (poll.state === "exited") {
          const exitCode = poll.exitCode
          // Capture the FULL stderr from qemu-img BEFORE deleting the progress file.
          // qemu-img writes both progress lines (carriage-return separated) and error
          // messages to stderr; on failure the last lines are usually the actual error.
          // Without this we'd surface the useless "exit 1" generic, hiding the root cause
          // (locked file, bad descriptor, permission denied, broken vmdk chain, etc.).
          let stderrTail = ""
          if (exitCode !== 0) {
            const stderrCapture = await executeSSH(
              config.targetConnectionId,
              nodeIp,
              `tail -c 2000 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | grep -v '/100%' | tail -10`,
            )
            stderrTail = (stderrCapture.output || "").trim()
          }
          await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${convertScript}" "${pidFile}" "${exitFile}" "${progressFile}"`)
          if (exitCode !== 0) {
            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${outputFile}"`)
            throw new Error(
              `qemu-img convert failed (exit ${exitCode}) on ${sourcePath}. ` +
              `Source format: ${inputFormat}, target format: ${importFormat}. ` +
              (stderrTail
                ? `qemu-img stderr (last lines): ${stderrTail}`
                : `No stderr captured. Common causes: VMDK descriptor references missing -flat file (vSAN object access issue), VMDK locked by running VM (power off and retry), or sparse VMDK with broken extent map.`),
            )
          }
          break
        }
      }

      const elapsed = (Date.now() - startTime) / 1000
      const fileSizeResult = await executeSSH(config.targetConnectionId, nodeIp, `stat -c %s "${outputFile}" 2>/dev/null || echo 0`)
      const outputSize = Number.parseInt(fileSizeResult.output?.trim() || "0", 10)
      const speedBps = elapsed > 0 ? disk.capacityBytes / elapsed : 0
      const transferSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`
      await appendLog(jobId, `Conversion complete: ${diskSizeGB} GB in ${elapsed.toFixed(0)}s (${transferSpeed}), output ${(outputSize / 1073741824).toFixed(1)} GB`, "success")

      // The converted qcow2 is the future volume (adopted by rename): sample it
      // against the mounted source and check its structure before it is attached.
      await verifyCopiedDisk(i, disk,
        inputFormat === "vmdk" ? { kind: "image", path: sourcePath, format: "vmdk" } : { kind: "raw", path: sourcePath },
        { kind: "image", path: outputFile, format: "qcow2" }, outputFile)

      // Import into Proxmox storage
      await appendLog(jobId, `Adding disk to storage "${diskStorage}"...`)
      await updateJob(jobId, "transferring", { currentStep: `importing_disk_${i + 1}` })

      // Rename-or-import (#292): the converted image was written into the target
      // storage's own images/<vmid> directory, so adopting it by rename skips the
      // second full disk copy `qm disk import` used to do here. The shared helper
      // owns the guard rails, the import fallback and the attach.
      const { volumeId: diskVolume, adopted } = await adoptImportAndAttachFileVolume({
        pveConn,
        targetNode: config.targetNode,
        connectionId: config.targetConnectionId,
        nodeIp,
        sourcePath: outputFile,
        targetStorage: diskStorage,
        imagesDir,
        targetVmid: targetVmid!,
        format: importFormat,
        slot: diskSlot,
        driveOpts,
        diskLabel: `Disk ${i + 1}`,
        taken: adoptedVolumes,
        onLog: (m, level) => appendLog(jobId, m, level),
      })
      if (adopted) adoptedVolumes.push({ volumeId: diskVolume, devicePath: "" })
    }

    // Stream disk via SSHFS for block storage (dd or qemu-img convert to pre-allocated device)
    async function streamDiskViaSshfsToBlock(i: number, disk: EsxiDiskInfo, devicePath: string) {
      const diskSizeGB = (disk.capacityBytes / 1073741824).toFixed(1)
      await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Streaming "${disk.label}" via SSHFS to block device (${diskSizeGB} GB)...`)

      const flatPath = disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
      let sshfsDiskPath = `${sshfsMountPath}/${flatPath}`
      let useVmdkDescriptor = false

      // Verify file exists
      const checkFile = await executeSSH(config.targetConnectionId, nodeIp, fileExistsCommand(sshfsDiskPath))
      if (checkFile.output?.trim() !== "EXISTS") {
        // -flat.vmdk not found (common on vSAN where data is object-backed)
        // Fall back to VMDK descriptor - qemu-img can read it and follow references to actual data
        const altPath = `${sshfsMountPath}/${disk.relativePath}`
        const checkAlt = await executeSSH(config.targetConnectionId, nodeIp, fileExistsCommand(altPath))
        if (checkAlt.output?.trim() === "EXISTS") {
          sshfsDiskPath = altPath
          useVmdkDescriptor = true
          await appendLog(jobId, `Using VMDK descriptor (vSAN/object storage): qemu-img convert will read disk data via descriptor`, "info")
        } else {
          throw new Error(`Disk file not found via SSHFS: ${sshfsDiskPath} (also tried descriptor: ${altPath})`)
        }
      }

      await updateJob(jobId, "transferring", {
        currentStep: `streaming_disk_${i + 1}`,
        currentDisk: i,
        bytesTransferred: BigInt(0),
        totalBytes: BigInt(disk.capacityBytes),
      })

      const ctrlPrefix = `/tmp/proxcenter-mig-${jobId}-sshfsblk${i}`
      const progressFile = `${ctrlPrefix}.progress`
      const pidFile = `${ctrlPrefix}.pid`
      const exitFile = `${ctrlPrefix}.exit`
      const transferScript = `${ctrlPrefix}.sh`

      if (useVmdkDescriptor) {
        // vSAN / object storage: use qemu-img convert to read VMDK descriptor and write raw to block device
        // qemu-img understands VMDK format and follows descriptor references to the actual data objects
        await executeSSH(config.targetConnectionId, nodeIp,
          writeScriptCommand(transferScript, qemuImgConvertScript({ inputFormat: "vmdk", outputFormat: "raw", sourcePath: sshfsDiskPath, outputPath: devicePath, progressFile, exitFile }), "XFEREOF")
        )
      } else {
        // VMFS / standard: flat VMDK is raw data, dd directly to block device (faster, no conversion overhead)
        await executeSSH(config.targetConnectionId, nodeIp,
          writeScriptCommand(transferScript, ddCopyScript({ sourcePath: sshfsDiskPath, devicePath, progressFile, exitFile }), "XFEREOF")
        )
      }

      const startCmd = await executeSSH(config.targetConnectionId, nodeIp,
        detachedScriptCommand(transferScript))
      const pid = parseBackgroundPid(startCmd.output)
      if (!startCmd.success || !pid) {
        throw new Error(`Failed to start ${useVmdkDescriptor ? 'qemu-img convert' : 'dd'}: ${startCmd.error || startCmd.output}`)
      }
      await executeSSH(config.targetConnectionId, nodeIp, `echo ${pid} > "${pidFile}"`)

      const totalBytes = disk.capacityBytes
      let transferredBytes = 0
      const startTime = Date.now()

      let pollFailures = 0
      while (true) {
        if (isCancelled(jobId)) {
          await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${transferScript}" "${pidFile}" "${exitFile}" "${progressFile}"`)
          throw new Error("Migration cancelled")
        }
        await new Promise(r => setTimeout(r, 3000))

        if (useVmdkDescriptor) {
          // Parse qemu-img progress: outputs lines like "(12.34/100%)"
          const progressResult = await executeSSH(config.targetConnectionId, nodeIp,
            `tail -c 100 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | grep -oP '[\\d.]+(?=/100%)' | tail -1 || echo 0`)
          const pct = Number.parseFloat(progressResult.output?.trim() || "0") || 0
          transferredBytes = Math.round((pct / 100) * totalBytes)
        } else {
          // Parse dd progress: "123456789 bytes ..."
          const progressResult = await executeSSH(config.targetConnectionId, nodeIp,
            `tail -c 200 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | grep -oP '^\\d+' | tail -1 || echo 0`)
          transferredBytes = Number.parseInt(progressResult.output?.trim() || "0", 10) || 0
        }

        const elapsed = (Date.now() - startTime) / 1000
        const speedBps = elapsed > 0 ? transferredBytes / elapsed : 0
        const transferSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`

        const diskProgress = totalBytes > 0 ? Math.min(Math.round((transferredBytes / totalBytes) * 100), 99) : 0
        const overallProgress = Math.round((i / vmConfig.disks.length) * 100 + (diskProgress / vmConfig.disks.length))

        await updateJob(jobId, "transferring", {
          bytesTransferred: BigInt(transferredBytes),
          transferSpeed: `SSHFS: ${transferSpeed}`,
          progress: isLive ? Math.round(overallProgress * 0.7) : overallProgress,
        })

        const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${exitFile}" 2>/dev/null || echo RUNNING`)
        const poll = interpretPollExit(exitCheck)
        if (poll.state === "unknown") {
          pollFailures++
          if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
            await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(pid)}; rm -f "${transferScript}" "${pidFile}" "${exitFile}" "${progressFile}"`)
            throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
          }
          await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
          continue
        }
        pollFailures = 0
        if (poll.state === "exited") {
          const exitCode = poll.exitCode
          // Capture stderr tail BEFORE deleting progressFile (same bug as transferDiskViaSshfs).
          let stderrTail = ""
          if (exitCode !== 0) {
            const stderrCapture = await executeSSH(
              config.targetConnectionId,
              nodeIp,
              `tail -c 2000 "${progressFile}" 2>/dev/null | tr '\\r' '\\n' | grep -v '/100%' | tail -10`,
            )
            stderrTail = (stderrCapture.output || "").trim()
          }
          await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${transferScript}" "${pidFile}" "${exitFile}" "${progressFile}"`)
          if (exitCode !== 0) {
            const tool = useVmdkDescriptor ? 'qemu-img convert' : 'dd'
            throw new Error(
              `${tool} failed (exit ${exitCode}) on ${sshfsDiskPath} -> ${devicePath}. ` +
              (stderrTail
                ? `${tool} stderr (last lines): ${stderrTail}`
                : `No stderr captured. For vSAN: descriptor may reference unreachable -flat object. For block storage: target device may be in use or wrong size.`),
            )
          }
          break
        }
      }

      const elapsed = (Date.now() - startTime) / 1000
      const speedBps = elapsed > 0 ? transferredBytes / elapsed : 0
      const transferSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`
      await appendLog(jobId, `SSHFS streaming complete: ${(transferredBytes / 1073741824).toFixed(1)} GB in ${elapsed.toFixed(0)}s (${transferSpeed})`, "success")

      // Source bytes from the mounted datastore (the flat file, or the VMDK
      // descriptor through qemu-nbd on vSAN), target bytes from the still-mapped
      // device (roadmap#1).
      await verifyCopiedDisk(i, disk,
        useVmdkDescriptor ? { kind: "image", path: sshfsDiskPath, format: "vmdk" } : { kind: "raw", path: sshfsDiskPath },
        { kind: "raw", path: devicePath })

      // Unmap RBD device if we mapped it
      const allocVol = allocatedVolumes.find(v => v.devicePath === devicePath)
      if (allocVol?.rbdMapped) {
        await executeSSH(config.targetConnectionId, nodeIp, `rbd unmap "${devicePath}" 2>/dev/null`).catch(() => {})
      }
    }

    // Helper: download a disk from ESXi via vmkfstools clone + SSH dd pipe (for live migration)
    // Flow: 1) vmkfstools -i on ESXi to clone VMDK (works on locked disks via VMFS API)
    //       2) SSH dd to pipe the clone (unlocked) from ESXi to PVE node
    //       3) Cleanup clone on ESXi
    async function downloadDiskViaSsh(i: number, disk: EsxiDiskInfo, needsClone = false) {
      const diskSizeGB = (disk.capacityBytes / 1073741824).toFixed(1)
      const tmpFile = diskTmpFile(i)
      const { esxiHost, esxiSshPort, esxiSshUser, setupCmd, sshPrefix, cleanupCmd } = buildEsxiSshPrefix(tmpFile)
      await stageEsxiSecret()

      // Build the VMFS path
      const flatPath = disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
      const flatVmfsPath = vmfsPath(disk.datastoreName, flatPath)
      // Clone path on ESXi datastore (temporary, cleaned up after download)
      const cloneName = `.proxcenter-clone-${jobId}-disk${i}`
      const cloneVmdkPath = vmfsPath(disk.datastoreName, `${cloneName}.vmdk`)
      const cloneFlatPath = vmfsPath(disk.datastoreName, `${cloneName}-flat.vmdk`)

      let downloadPath = flatVmfsPath
      let cloneCreated = false

      if (needsClone) {
        // Step 1: Clone VMDK on ESXi using vmkfstools (works on locked/running VMDKs after snapshot)
        await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Cloning "${disk.label}" on ESXi via vmkfstools (${diskSizeGB} GB)...`)
        await updateJob(jobId, "transferring", {
          currentStep: `cloning_disk_${i + 1}`,
          currentDisk: i,
          bytesTransferred: BigInt(0),
          totalBytes: BigInt(disk.capacityBytes),
        })

        // Set once vmkfstools is launched: stops it on the node, the clone file
        // is then removed from the ESXi host by the catch below.
        let stopClone: (() => Promise<unknown>) | null = null
        try {
          const descriptorPath = vmfsPath(disk.datastoreName, disk.relativePath)

          // Run vmkfstools clone in background on ESXi (via PVE → ESXi SSH)
          const cloneTmpPrefix = `/tmp/proxcenter-mig-${jobId}-clone${i}`
          const { esxiHost: clHost, esxiSshPort: clPort, esxiSshUser: clUser, setupCmd: clSetup, sshPrefix: clSshPrefix, cleanupCmd: clCleanup } = buildEsxiSshPrefix(cloneTmpPrefix)
          await stageEsxiSecret()
          const cloneScript = `${cloneTmpPrefix}.sh`
          const cloneExitFile = `${cloneTmpPrefix}.exit`
          const cloneErrFile = `${cloneTmpPrefix}.stderr`
          const cloneOutFile = `${cloneTmpPrefix}.out`

          const cloneSshCmd = `${esxiSshCommand(clSshPrefix, clPort, clUser, clHost, vmkfstoolsCloneCommand(descriptorPath, cloneVmdkPath))} >${shellEscape(cloneOutFile)} 2>${shellEscape(cloneErrFile)}`

          await executeSSH(config.targetConnectionId, nodeIp,
            `cat > "${cloneScript}" << 'CLEOF'\n${clSetup}\n${cloneSshCmd}\nEXIT_CODE=$?\n${clCleanup}\necho $EXIT_CODE > "${cloneExitFile}"\nCLEOF`
          )

          const startClone = await executeSSH(config.targetConnectionId, nodeIp,
            detachedScriptCommand(cloneScript)
          )
          // The pid leads the clone's process group and lands in its stop command.
          const clonePid = parseBackgroundPid(startClone.output)
          if (!startClone.success || !clonePid) {
            throw new Error(`Failed to start vmkfstools: ${startClone.error || startClone.output}`)
          }
          stopClone = () => executeSSH(config.targetConnectionId, nodeIp,
            `${stopTransferCommand(clonePid)}; rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`).catch(() => {})

          // Poll for clone completion with progress tracking via clone file size on ESXi
          const cloneStartTime = Date.now()
          let pollFailures = 0
          while (true) {
            if (isCancelled(jobId)) throw new Error("Migration cancelled")
            if (Date.now() - cloneStartTime > 3600000) throw new Error("vmkfstools clone timed out (1h)")

            await new Promise(r => setTimeout(r, 5000))

            // Check clone file size on ESXi for progress (via nested SSH with sshpass setup)
            try {
              const sizeCheck = await executeSSH(config.targetConnectionId, nodeIp,
                `${clSetup} && ${esxiSshCommand(clSshPrefix, clPort, clUser, clHost, fileSizeCommand(cloneFlatPath))} 2>/dev/null`
              )
              const clonedBytes = Number.parseInt(sizeCheck.output?.trim() || "0", 10) || 0
              if (clonedBytes > 0) {
                const cloneProgress = Math.min(Math.round((clonedBytes / disk.capacityBytes) * 100), 99)
                const elapsed = (Date.now() - cloneStartTime) / 1000
                const speed = elapsed > 0 ? clonedBytes / elapsed : 0
                const speedStr = speed > 1048576 ? `${(speed / 1048576).toFixed(1)} MB/s` : `${(speed / 1024).toFixed(0)} KB/s`
                await updateJob(jobId, "transferring", {
                  currentStep: `cloning_disk_${i + 1}`,
                  bytesTransferred: BigInt(clonedBytes),
                  totalBytes: BigInt(disk.capacityBytes),
                  transferSpeed: `Cloning: ${speedStr}`,
                  progress: Math.round(cloneProgress * 0.3),
                })
              }
            } catch {
              // Progress check failed — non-critical, continue polling
            }

            const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${cloneExitFile}" 2>/dev/null || echo RUNNING`)
            const poll = interpretPollExit(exitCheck)
            if (poll.state === "unknown") {
              pollFailures++
              if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`)
                throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
              }
              await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
              continue
            }
            pollFailures = 0
            if (poll.state === "running") continue

            const exitCode = poll.exitCode
            if (exitCode !== 0) {
              const stderrContent = await executeSSH(config.targetConnectionId, nodeIp, `cat "${cloneErrFile}" 2>/dev/null | head -c 500`)
              const errMsg = stderrContent.output?.trim() || "(no output)"
              await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`)
              throw new Error(`vmkfstools failed (exit ${exitCode}): ${errMsg}`)
            }

            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${cloneScript}" "${cloneExitFile}" "${cloneErrFile}" "${cloneOutFile}" "${cloneTmpPrefix}.esxi-key"`)
            break
          }

          cloneCreated = true
          downloadPath = cloneFlatPath
          const cloneTime = Math.round((Date.now() - cloneStartTime) / 1000)
          await appendLog(jobId, `Clone created on ESXi datastore (${cloneTime}s)`, "success")
        } catch (cloneErr: any) {
          // Cancel, timeout, lost node or vmkfstools error: the partial clone is
          // not kept. vmkfstools runs on the ESXi host and goes on cloning once
          // the ssh that started it is gone, so it is stopped there as well
          // before its files are removed (roadmap#217).
          if (stopClone) {
            await stopClone()
            await removeEsxiClone(cloneVmdkPath, cloneFlatPath).catch((e: any) => {
              void appendLog(jobId, `Warning: failed to cleanup ESXi clone: ${e.message}`, "warn")
            })
          }
          throw new Error(`vmkfstools clone failed: ${cloneErr.message}`)
        }
      }

      // Step 2: Download via SSH dd pipe (clone is unlocked, or VM is off so original is unlocked)
      await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Downloading "${disk.label}" via SSH dd (${diskSizeGB} GB)...`)
      await appendLog(jobId, `Source path: ${downloadPath}`, "info")

      await updateJob(jobId, "transferring", {
        currentStep: `downloading_disk_${i + 1}`,
        currentDisk: i,
        bytesTransferred: BigInt(0),
        totalBytes: BigInt(disk.capacityBytes),
      })

      const pidFile = `${tmpFile}.pid`
      const dlScript = `${tmpFile}.dl.sh`
      const errFile = `${tmpFile}.stderr`
      const sshCmd = `${esxiSshCommand(sshPrefix, esxiSshPort, esxiSshUser, esxiHost, ddReadCommand(downloadPath))} > ${shellEscape(`${tmpFile}.vmdk`)} 2>${shellEscape(errFile)}`

      await executeSSH(config.targetConnectionId, nodeIp,
        `cat > "${dlScript}" << 'DLEOF'\n${setupCmd}\n${sshCmd}\nEXIT_CODE=$?\n${cleanupCmd}\necho $EXIT_CODE > "${pidFile}.exit"\nDLEOF`
      )

      const startDl = await executeSSH(
        config.targetConnectionId, nodeIp,
        detachedScriptCommand(dlScript)
      )
      const ddPid = parseBackgroundPid(startDl.output)
      if (!startDl.success || !ddPid) {
        if (cloneCreated) await removeEsxiClone(cloneVmdkPath, cloneFlatPath).catch(() => {})
        throw new Error(`Failed to start SSH download: ${startDl.error || startDl.output}`)
      }
      await executeSSH(config.targetConnectionId, nodeIp, `echo ${ddPid} > "${pidFile}"`)

      const totalBytes = disk.capacityBytes
      let downloadedBytes = 0
      let downloadSpeed = ""
      let downloadTime = 0
      const startTime = Date.now()

      try {
        let pollFailures = 0
        while (true) {
          if (isCancelled(jobId)) {
            await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(ddPid)}; rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${dlScript}" "${tmpFile}.esxi-key" "${errFile}"`)
            throw new Error("Migration cancelled")
          }

          await new Promise(r => setTimeout(r, 3000))

          const exitCheck = await executeSSH(config.targetConnectionId, nodeIp, `cat "${pidFile}.exit" 2>/dev/null || echo RUNNING`)
          const poll = interpretPollExit(exitCheck)
          if (poll.state === "unknown") {
            pollFailures++
            if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
              await executeSSH(config.targetConnectionId, nodeIp, `${stopTransferCommand(ddPid)}; rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${dlScript}" "${tmpFile}.esxi-key" "${errFile}"`)
              throw new Error(`Lost contact with the Proxmox node while monitoring the transfer (${pollFailures} consecutive SSH failures, last: ${poll.reason})`)
            }
            await appendLog(jobId, `Progress poll failed (${poll.reason}); retrying (${pollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES})`, "warn")
            continue
          }
          pollFailures = 0
          const isRunning = poll.state === "running"

          const sizeResult = await executeSSH(config.targetConnectionId, nodeIp, `stat -c %s "${tmpFile}.vmdk" 2>/dev/null || echo 0`)
          const currentSize = Number.parseInt(sizeResult.output?.trim() || "0", 10) || 0
          downloadedBytes = currentSize

          const elapsed = (Date.now() - startTime) / 1000
          const speedBps = elapsed > 0 ? currentSize / elapsed : 0
          downloadSpeed = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`

          const diskProgress = totalBytes > 0 ? Math.min(Math.round((currentSize / totalBytes) * 100), 99) : 0
          const overallProgress = Math.round((i / vmConfig.disks.length) * 100 + (diskProgress / vmConfig.disks.length))

          await updateJob(jobId, "transferring", {
            bytesTransferred: BigInt(currentSize),
            transferSpeed: downloadSpeed,
            progress: Math.round(overallProgress * 0.7),
          })

          if (!isRunning) {
            const exitCode = poll.state === "exited" ? poll.exitCode : 0
            downloadTime = elapsed

            if (exitCode !== 0) {
              // Check if the file was actually downloaded despite non-zero exit (SSH warnings can cause exit 1)
              const fileSizeOnError = await executeSSH(config.targetConnectionId, nodeIp, `stat -c %s "${tmpFile}.vmdk" 2>/dev/null || echo 0`)
              const actualSizeOnError = Number.parseInt(fileSizeOnError.output?.trim() || "0", 10)
              const expectedMin = Math.floor(disk.capacityBytes * 0.9) // Allow 10% tolerance for thin disks

              if (actualSizeOnError >= expectedMin) {
                // File looks complete despite non-zero exit — SSH warning, not a real error
                await appendLog(jobId, `SSH exited with code ${exitCode} but file size looks correct (${(actualSizeOnError / 1073741824).toFixed(1)} GB) — continuing`, "warn")
              } else {
                const stderrContent = await executeSSH(config.targetConnectionId, nodeIp, `cat "${errFile}" 2>/dev/null | head -c 500`)
                const errMsg = stderrContent.output?.trim() || "(no stderr output)"
                await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${dlScript}" "${tmpFile}.esxi-key" "${errFile}"`)
                throw new Error(`SSH dd download failed (exit ${exitCode}): ${errMsg}`)
              }
            }

            const fileSizeCheck = await executeSSH(config.targetConnectionId, nodeIp, `stat -c %s "${tmpFile}.vmdk" 2>/dev/null || echo 0`)
            const actualSize = Number.parseInt(fileSizeCheck.output?.trim() || "0", 10)
            if (actualSize < 1048576) {
              await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpFile}.vmdk" "${pidFile}" "${pidFile}.exit" "${dlScript}" "${tmpFile}.esxi-key"`)
              throw new Error(`SSH dd produced a ${actualSize}-byte file (expected ~${diskSizeGB} GB)`)
            }

            await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${pidFile}" "${pidFile}.exit" "${dlScript}" "${tmpFile}.esxi-key" "${errFile}"`)
            break
          }
        }
      } finally {
        // Step 3: Always cleanup the clone on ESXi
        if (cloneCreated) {
          await removeEsxiClone(cloneVmdkPath, cloneFlatPath).catch((e) => {
            void appendLog(jobId, `Warning: failed to cleanup ESXi clone: ${e.message}`, "warn")
          })
        }
      }

      await updateJob(jobId, "transferring", {
        bytesTransferred: BigInt(downloadedBytes),
        transferSpeed: downloadSpeed,
      })
      await appendLog(jobId, `SSH download complete: ${(downloadedBytes / 1073741824).toFixed(1)} GB in ${downloadTime.toFixed(0)}s (${downloadSpeed})`, "success")
    }

    // Helper: convert + import + attach a single disk
    async function convertAndImportDisk(i: number) {
      const tmpFile = diskTmpFile(i)
      // Format and images directory of THIS disk's storage.
      const { storage: diskStorage, importFormat, imagesDir } = diskTarget(i)
      // Slot from the mapper: sata0 for the boot disk of OVMF guests (the firmware
      // cannot enumerate an LSI controller) and of Windows guests (no boot-start
      // VirtIO driver in an untouched guest, #653), IDE and SATA source disks on
      // their own bus, SCSI data disks on SCSI for performance.
      const diskSlot = pveParams.diskSlots[i] ?? `scsi${i}`
      const driveOpts = diskDriveOpts(i, diskSlot)

      // Convert VMDK to target format
      await appendLog(jobId, `[Disk ${i + 1}/${vmConfig.disks.length}] Converting to ${importFormat} format...`)
      await updateJob(jobId, "transferring", { currentStep: `converting_disk_${i + 1}` })

      const convertResult = await executeSSHWithTimeout(
        prisma, config.targetConnectionId, nodeIp,
        `qemu-img convert -f raw -O ${importFormat} "${tmpFile}.vmdk" "${tmpFile}.${importFormat}" 2>&1 && echo CONVERT_OK`,
        14400000
      )
      if (!convertResult.success || !convertResult.output?.includes("CONVERT_OK")) {
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpFile}.vmdk" "${tmpFile}.${importFormat}"`)
        throw new Error(`Conversion failed: ${convertResult.error || convertResult.output}`)
      }
      await appendLog(jobId, `Conversion to ${importFormat} complete`, "success")
      await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpFile}.vmdk"`)

      // The converted qcow2 is the future volume (adopted by rename): sample it
      // against the datastore file (range requests) and check its structure.
      await verifyCopiedDisk(i, vmConfig.disks[i], esxiHttpsSource(vmConfig.disks[i]),
        { kind: "image", path: `${tmpFile}.${importFormat}`, format: "qcow2" }, `${tmpFile}.${importFormat}`)

      if (isCancelled(jobId)) throw new Error("Migration cancelled")

      // Import disk into Proxmox storage
      await appendLog(jobId, `Adding disk to storage "${diskStorage}"...`)
      await updateJob(jobId, "transferring", { currentStep: `importing_disk_${i + 1}` })

      // Rename-or-import (#292): the shared helper adopts the converted image by
      // rename when it can, imports it otherwise, and attaches the result. See
      // adoptImportAndAttachFileVolume for the guard rails.
      const { volumeId: diskVolume, adopted } = await adoptImportAndAttachFileVolume({
        pveConn,
        targetNode: config.targetNode,
        connectionId: config.targetConnectionId,
        nodeIp,
        sourcePath: `${tmpFile}.${importFormat}`,
        targetStorage: diskStorage,
        imagesDir,
        targetVmid: targetVmid!,
        format: importFormat,
        slot: diskSlot,
        driveOpts,
        diskLabel: `Disk ${i + 1}`,
        taken: adoptedVolumes,
        onLog: (m, level) => appendLog(jobId, m, level),
      })
      if (adopted) adoptedVolumes.push({ volumeId: diskVolume, devicePath: "" })
    }

    // Mount SSHFS if transfer mode requires it
    // All disks on the same datastore share one mount; multiple datastores need separate mounts
    const sshfsMountedDatastores = new Map<string, string>() // datastoreName → mountPath
    if (useSSHFS) {
      const datastores = [...new Set(vmConfig.disks.map(d => d.datastoreName))]
      for (const ds of datastores) {
        const baseMountPath = sshfsMountPath
        // For multi-datastore VMs, append datastore name to mount path
        if (datastores.length > 1) {
          sshfsMountPath = `${baseMountPath}-${ds.replaceAll(/[^a-zA-Z0-9_-]/g, '_')}`
        }
        const mountPath = await mountSshfs(ds)
        sshfsMountedDatastores.set(ds, mountPath)
        if (datastores.length > 1) {
          sshfsMountPath = baseMountPath // restore
        }
      }
    }

    try {

    if (isSshfsBoot) {
      // ── SSHFS Boot mode: near-zero downtime ──
      // Flow: stop VMware VM → boot Proxmox VM from SSHFS-mounted VMDKs → drive-mirror to local storage
      // Downtime = VMware stop + Proxmox boot (seconds). Disk copy runs in background while VM is live.

      await appendLog(jobId, "=== SSHFS BOOT: Near-zero downtime migration ===", "info")

      // ── Phase 1: Deploy temp SSH key to ESXi (QEMU libssh requires key auth) ──
      const esxiHost = esxiSshHost(esxiUrl)
      const esxiSshPort = esxiConn.sshPort || 22
      const esxiSshUser = esxiConn.sshUser || "root"
      const esxiPass = esxiConn.sshPassEnc ? decryptSecret(esxiConn.sshPassEnc) : ""
      const esxiKeyRaw = (esxiConn.sshAuthMethod === "key" && esxiConn.sshKeyEnc) ? decryptSecret(esxiConn.sshKeyEnc) : ""
      // QEMU's ssh driver and the key deployment below check the ESXi host key.
      const bootTrust = await ensureEsxiHostTrust()

      const tmpKeyPath = `/tmp/proxcenter-sshfsboot-${jobId}-key`
      let qemuSshKeyPath = ""
      let useSshfsForBoot = false
      let ndbSocketPaths: string[] = []

      if (esxiKeyRaw) {
        // Already have a key - just write it to PVE node
        await executeSSH(config.targetConnectionId, nodeIp,
          `umask 077; cat > ${shellEscape(tmpKeyPath)}`, 30_000, { stdin: withTrailingNewline(esxiKeyRaw) })
        qemuSshKeyPath = tmpKeyPath
        await appendLog(jobId, "Using existing SSH key for QEMU SSH driver", "info")
      } else if (esxiPass) {
        // Generate a temp key and deploy to ESXi
        await appendLog(jobId, "Deploying temporary SSH key to ESXi...", "info")

        // Generate RSA key on PVE node (best ESXi compatibility)
        const genResult = await executeSSH(config.targetConnectionId, nodeIp,
          `ssh-keygen -t rsa -b 4096 -f "${tmpKeyPath}" -N '' -q -C 'proxcenter-sshfsboot-${jobId}' 2>&1 && echo KEYGEN_OK`)
        if (!genResult.success || !genResult.output?.includes("KEYGEN_OK")) {
          throw new Error(`Failed to generate SSH key: ${genResult.error || genResult.output}`)
        }

        // Read public key
        const pubKeyResult = await executeSSH(config.targetConnectionId, nodeIp, `cat "${tmpKeyPath}.pub"`)
        const pubKey = pubKeyResult.output?.trim()
        if (!pubKey) throw new Error("Failed to read generated SSH public key")

        // Deploy to ESXi via nested SSH (using sshpass for password auth)
        // ESXi stores keys in /etc/ssh/keys-<user>/authorized_keys
        const esxiSshOpts = `${esxiStrictSshOptions(esxiKnownHostsFile)} -o LogLevel=ERROR -o ConnectTimeout=15 -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PreferredAuthentications=keyboard-interactive,password`

        const deployCmd = sshpassEsxiCommand(esxiSshOpts, esxiSshPort, esxiSshUser, esxiHost, authorizedKeysDeployCommand(esxiSshUser, pubKey, "etc"))
        const deployResult = await executeSSH(config.targetConnectionId, nodeIp, deployCmd, undefined, { stdin: esxiPasswordStdin(esxiPass) })

        if (!deployResult.output?.includes("DEPLOYED")) {
          // Fallback: try ~/.ssh/authorized_keys
          const deployCmd2 = sshpassEsxiCommand(esxiSshOpts, esxiSshPort, esxiSshUser, esxiHost, authorizedKeysDeployCommand(esxiSshUser, pubKey, "home"))
          const deployResult2 = await executeSSH(config.targetConnectionId, nodeIp, deployCmd2, undefined, { stdin: esxiPasswordStdin(esxiPass) })

          if (!deployResult2.output?.includes("DEPLOYED")) {
            await appendLog(jobId, "SSH key deployment to ESXi failed - will use SSHFS/FUSE fallback for boot", "warn")
          }
        }

        // Verify key-based login works
        const verifyResult = await executeSSH(config.targetConnectionId, nodeIp,
          esxiKeyLoginProbeCommand(tmpKeyPath, `${esxiStrictSshOptions(esxiKnownHostsFile)} -o BatchMode=yes -o ConnectTimeout=10 -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PubkeyAcceptedAlgorithms=+ssh-rsa,ssh-ed25519`, esxiSshPort, esxiSshUser, esxiHost))

        if (verifyResult.output?.includes("KEYOK")) {
          qemuSshKeyPath = tmpKeyPath
          await appendLog(jobId, "SSH key deployed and verified", "success")
        } else {
          await appendLog(jobId, "SSH key verification failed - will use SSHFS/FUSE fallback for boot", "warn")
        }
      }

      // ── Phase 2: Test QEMU SSH driver connectivity ──
      let bootMethod: "qemu-ssh" | "sshfs" | "nbd" | null = null
      const diskBus = vmConfig.disks[0]?.controllerType?.toLowerCase()?.includes("scsi") ? "scsi" : "sata"
      const firstDisk = vmConfig.disks[0]

      // Detect vSAN: -flat.vmdk doesn't exist as a separate POSIX file on vSAN
      // We need to check via SSHFS whether the flat file or the descriptor should be used
      const firstFlatPath = firstDisk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
      const firstDescriptorPath = firstDisk.relativePath
      let useVmdkFormat = false // true when we must use VMDK descriptor instead of flat raw

      // Check if -flat.vmdk exists (won't on vSAN)
      if (useSSHFS) {
        const firstMountPath = sshfsMountedDatastores.get(firstDisk.datastoreName) || sshfsMountPath
        const flatCheck = await executeSSH(config.targetConnectionId, nodeIp,
          fileExistsCommand(`${firstMountPath}/${firstFlatPath}`))
        if (flatCheck.output?.trim() !== "EXISTS") {
          const descCheck = await executeSSH(config.targetConnectionId, nodeIp,
            fileExistsCommand(`${firstMountPath}/${firstDescriptorPath}`))
          if (descCheck.output?.trim() === "EXISTS") {
            useVmdkFormat = true
            await appendLog(jobId, "vSAN detected: -flat.vmdk not found, using VMDK descriptor with format=vmdk", "info")
          }
        }
      }

      // Resolve disk path and format based on vSAN detection
      const bootDiskFile = useVmdkFormat ? firstDescriptorPath : firstFlatPath
      const bootDiskFormat = useVmdkFormat ? "vmdk" : "raw"
      const firstEsxiPath = `/vmfs/volumes/${firstDisk.datastoreName}/${bootDiskFile}`

      if (qemuSshKeyPath) {
        await appendLog(jobId, "Testing QEMU SSH driver connectivity...", "info")
        const qemuTestResult = await executeSSH(config.targetConnectionId, nodeIp,
          qemuImgSshProbeCommand({ host: esxiHost, port: esxiSshPort, path: firstEsxiPath, user: esxiSshUser, identityFile: qemuSshKeyPath, hostKeyCheck: qemuHostKeyCheck(bootTrust) }))

        if (qemuTestResult.output?.includes("virtual size") || qemuTestResult.output?.includes("file format")) {
          bootMethod = "qemu-ssh"
          await appendLog(jobId, `QEMU SSH driver: connection OK (format=${bootDiskFormat})`, "success")
        } else {
          await appendLog(jobId, `QEMU SSH driver test failed: ${qemuTestResult.output?.substring(0, 200)}`, "warn")
        }
      }

      // Fallback: SSHFS/FUSE - QEMU reads from local FUSE mount path
      if (!bootMethod) {
        await appendLog(jobId, "Trying SSHFS/FUSE boot (QEMU reads from SSHFS mount)...", "info")
        const firstMountPath = sshfsMountedDatastores.get(firstDisk.datastoreName) || sshfsMountPath
        const firstFusePath = `${firstMountPath}/${bootDiskFile}`

        const fuseTestResult = await executeSSH(config.targetConnectionId, nodeIp,
          qemuImgInfoCommand(firstFusePath, useVmdkFormat ? "vmdk" : undefined))
        if (fuseTestResult.output?.includes("virtual size") || fuseTestResult.output?.includes("file format")) {
          useSshfsForBoot = true

          // AppArmor: QEMU on Proxmox is restricted - allow reading from FUSE mount
          await appendLog(jobId, "Setting AppArmor complain mode for FUSE access...", "info")
          await executeSSH(config.targetConnectionId, nodeIp,
            `aa-complain /etc/apparmor.d/usr.bin.kvm 2>/dev/null; ` +
            `if [ -f /etc/apparmor.d/local/usr.bin.kvm ]; then ` +
            `echo '${firstMountPath}/** rk,' >> /etc/apparmor.d/local/usr.bin.kvm 2>/dev/null; ` +
            `echo '/tmp/proxcenter-sshfs-*/** rk,' >> /etc/apparmor.d/local/usr.bin.kvm 2>/dev/null; ` +
            `apparmor_parser -r /etc/apparmor.d/usr.bin.kvm 2>/dev/null; fi`)

          bootMethod = "sshfs"
          await appendLog(jobId, "SSHFS/FUSE boot: QEMU can read mounted VMDKs", "success")
        } else {
          await appendLog(jobId, `SSHFS/FUSE test failed: ${fuseTestResult.output?.substring(0, 200)}`, "warn")
        }
      }

      // Fallback: NBD bridge - qemu-nbd serves SSHFS file via Unix socket, QEMU connects to NBD
      if (!bootMethod) {
        await appendLog(jobId, "Trying NBD bridge (qemu-nbd serves SSHFS files via Unix socket)...", "info")
        const nbdModResult = await executeSSH(config.targetConnectionId, nodeIp, "modprobe nbd max_part=0 2>/dev/null; which qemu-nbd 2>/dev/null")
        if (nbdModResult.success && nbdModResult.output?.trim()) {
          let nbdOk = true
          for (let di = 0; di < vmConfig.disks.length; di++) {
            const disk = vmConfig.disks[di]
            const diskFile = useVmdkFormat ? disk.relativePath : disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
            const mp = sshfsMountedDatastores.get(disk.datastoreName) || sshfsMountPath
            const fusePath = `${mp}/${diskFile}`
            const sockPath = `/tmp/proxcenter-nbd-${jobId}-${di}.sock`

            await executeSSH(config.targetConnectionId, nodeIp,
              `fuser -k "${sockPath}" 2>/dev/null; rm -f "${sockPath}"`)

            const nbdStart = await executeSSH(config.targetConnectionId, nodeIp,
              qemuNbdServeCommand(sockPath, bootDiskFormat, fusePath))

            await new Promise(r => setTimeout(r, 1000))
            const sockCheck = await executeSSH(config.targetConnectionId, nodeIp, `test -S "${sockPath}" && echo EXISTS`)
            if (nbdStart.success && sockCheck.output?.includes("EXISTS")) {
              ndbSocketPaths.push(sockPath)
              await appendLog(jobId, `NBD disk ${di + 1}: ${sockPath} serving ${fusePath}`, "info")
            } else {
              await appendLog(jobId, `NBD disk ${di + 1}: failed to start - ${nbdStart.output?.substring(0, 150)}`, "warn")
              nbdOk = false
              break
            }
          }
          if (nbdOk && ndbSocketPaths.length === vmConfig.disks.length) {
            bootMethod = "nbd"
            await appendLog(jobId, "NBD bridge ready", "success")
          }
        }
      }

      if (!bootMethod) {
        // All boot methods failed - fall back to regular SSHFS offline copy
        await appendLog(jobId, "All remote boot methods failed - falling back to offline SSHFS copy", "warn")
        // Clean up temp key
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpKeyPath}" "${tmpKeyPath}.pub"`)
        // Re-use the SSHFS offline transfer code path
        for (let i = 0; i < vmConfig.disks.length; i++) {
          await updateJob(jobId, "transferring", { currentDisk: i, progress: Math.round((i / vmConfig.disks.length) * 100) })
          const diskDs = vmConfig.disks[i].datastoreName
          if (sshfsMountedDatastores.has(diskDs)) sshfsMountPath = sshfsMountedDatastores.get(diskDs)!
          if (diskTarget(i).isFileBased) {
            await transferDiskViaSshfs(i, vmConfig.disks[i])
          } else {
            const vol = await allocateBlockVolume(i)
            await streamDiskViaSshfsToBlock(i, vmConfig.disks[i], vol.devicePath)
            if (isCancelled(jobId)) throw new Error("Migration cancelled")
            await attachBlockDisk(i, vol.volumeId)
          }
          await updateJob(jobId, "transferring", { currentDisk: i + 1, progress: Math.round(((i + 1) / vmConfig.disks.length) * 100) })
        }
      } else {
        // ── Phase 3: Allocate local target volumes for drive-mirror ──
        // One target per disk (#317, lot 2): a file-based storage gets a raw image
        // in its own images/<vmid>, a block storage a pvesm-allocated volume.
        const localTargets = vmConfig.disks.map((_, di) => diskTarget(di))
        await appendLog(jobId, `Boot method: ${bootMethod} - allocating local target volumes (${localVolumeKinds(localTargets)})...`, "info")
        const localVolumes: { volumeId: string, devicePath: string, isFileVol?: boolean }[] = []

        // Seed used disk numbers from current VM config so efidisk0 (which occupies
        // vm-<vmid>-disk-0.raw after `qm create --bios ovmf`) does not collide with data disks.
        const fileBasedUsedNums = new Set<number>()
        if (localTargets.some(t => t.isFileBased)) {
          const vmConfForAlloc = await pveFetch<Record<string, any>>(pveConn,
            `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/config`)
          for (const val of Object.values(vmConfForAlloc || {})) {
            if (typeof val === 'string') {
              const m = val.match(/vm-\d+-disk-(\d+)/)
              if (m) fileBasedUsedNums.add(Number.parseInt(m[1]))
            }
          }
        }

        for (let di = 0; di < vmConfig.disks.length; di++) {
          const diskSizeBytes = vmConfig.disks[di].capacityBytes
          const target = localTargets[di]
          if (target.isFileBased) {
            // File-based storage (dir, NFS, CIFS): create a raw image file for drive-mirror target
            const imgDir = target.imagesDir
            await executeSSH(config.targetConnectionId, nodeIp, `mkdir -p ${shellEscape(imgDir)}`)

            // Pick next free disk number, skipping slots already taken (efidisk0, tpmstate0, ...).
            let diskNum = 0
            while (fileBasedUsedNums.has(diskNum)) diskNum++
            fileBasedUsedNums.add(diskNum)

            const imgPath = `${imgDir}/vm-${targetVmid}-disk-${diskNum}.raw`
            const sizeGB = Math.ceil(diskSizeBytes / 1073741824)
            const createResult = await executeSSH(config.targetConnectionId, nodeIp,
              `qemu-img create -f raw ${shellEscape(imgPath)} ${sizeGB}G 2>&1`)
            if (!createResult.success) {
              throw new Error(`Failed to create disk image: ${createResult.error || createResult.output}`)
            }
            localVolumes.push({ volumeId: `${target.storage}:${targetVmid}/vm-${targetVmid}-disk-${diskNum}.raw`, devicePath: imgPath, isFileVol: true })
            await appendLog(jobId, `Disk ${di + 1}: ${imgPath} (${sizeGB} GB raw image on "${target.storage}")`, "info")
          } else {
            // Block storage (LVM, ZFS, RBD): pre-allocate volume
            const vol = await allocateBlockVolume(di)
            localVolumes.push(vol)
            await appendLog(jobId, `Disk ${di + 1}: ${vol.volumeId} -> ${vol.devicePath} (${(diskSizeBytes / 1073741824).toFixed(1)} GB)`, "info")
          }
        }

        // ── Phase 4: Write QEMU args to VM config ──
        // Build -drive and -device args for each disk pointing to the remote source
        const confPath = `/etc/pve/qemu-server/${targetVmid}.conf`
        const sshKeyOpt = qemuSshKeyPath ? `,file.identity-file=${qemuSshKeyPath}` : ""

        // Determine SCSI controller if needed
        let scsiControllerArgs = ""
        if (diskBus === "scsi") {
          // Read scsihw from VM config
          const scsihwResult = await executeSSH(config.targetConnectionId, nodeIp,
            `grep '^scsihw:' "${confPath}" 2>/dev/null`)
          const scsihwType = scsihwResult.output?.trim().split(":")[1]?.trim() || "virtio-scsi-pci"
          const scsiDeviceMap: Record<string, string> = {
            "pvscsi": "pvscsi",
            "virtio-scsi-pci": "virtio-scsi-pci",
            "virtio-scsi-single": "virtio-scsi-pci",
            "lsi": "lsi53c895a",
            "lsi53c810": "lsi53c810",
            "megasas": "megasas",
          }
          scsiControllerArgs = `-device ${scsiDeviceMap[scsihwType] || "virtio-scsi-pci"},id=scsihw0 `
        }

        const argsParts: string[] = []
        for (let di = 0; di < vmConfig.disks.length; di++) {
          const disk = vmConfig.disks[di]
          const diskFile = useVmdkFormat ? disk.relativePath : disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
          const driveId = `sshfs-disk${di}`

          let driveSpec = ""
          if (bootMethod === "qemu-ssh") {
            const esxiPath = `/vmfs/volumes/${disk.datastoreName}/${diskFile}`
            // A comma in a datastore name would otherwise start another QEMU option.
            driveSpec = `file.driver=ssh,file.host=${esxiHost},file.port=${esxiSshPort},file.path=${qemuOptionValue(esxiPath)},file.user=${esxiSshUser},${qemuHostKeyCheckOption(bootTrust)}${sshKeyOpt},format=${bootDiskFormat},if=none,id=${driveId},cache=writeback,aio=threads`
          } else if (bootMethod === "sshfs") {
            const mp = sshfsMountedDatastores.get(disk.datastoreName) || sshfsMountPath
            const fusePath = `${mp}/${diskFile}`
            driveSpec = `file=${qemuOptionValue(fusePath)},format=${bootDiskFormat},if=none,id=${driveId},cache=writeback,aio=threads,detect-zeroes=on`
          } else if (bootMethod === "nbd") {
            const sockPath = ndbSocketPaths[di]
            // NBD exports raw blocks regardless of source format (qemu-nbd handles conversion)
            driveSpec = `file.driver=nbd,file.path=${sockPath},format=raw,if=none,id=${driveId},cache=writeback,aio=threads`
          }

          // Device spec matching the disk controller
          let deviceSpec: string
          if (diskBus === "scsi" && !(di === 0 && pveParams.bootDiskSlot === "sata0")) {
            deviceSpec = `scsi-hd,bus=scsihw0.0,scsi-id=${di},lun=0,drive=${driveId},bootindex=${di}`
          } else {
            // Boot disk rides the q35 AHCI when the guest cannot boot from SCSI
            // (Windows / OVMF, #653) — mirrors the sata0 slot used at cutover.
            deviceSpec = `ide-hd,drive=${driveId},bus=ide.${Math.floor(di / 2)},unit=${di % 2},bootindex=${di}`
          }

          argsParts.push(`-drive ${driveSpec}`)
          argsParts.push(`-device ${deviceSpec}`)
        }

        const fullArgs = scsiControllerArgs + argsParts.join(" ")

        // Remove existing disk lines and add custom args
        for (let di = 0; di < vmConfig.disks.length; di++) {
          await executeSSH(config.targetConnectionId, nodeIp,
            `sed -i '/^scsi${di}:/d; /^sata${di}:/d; /^ide${di}:/d; /^virtio${di}:/d' "${confPath}"`)
        }
        await executeSSH(config.targetConnectionId, nodeIp,
          `sed -i '/^args:/d; /^boot:/d' "${confPath}"`)

        // Write args line (escape single quotes)
        const escapedArgs = fullArgs.replaceAll("'", "'\\''")
        await executeSSH(config.targetConnectionId, nodeIp,
          `echo 'args: ${escapedArgs}' >> "${confPath}"`)

        // Ensure key is readable by QEMU process
        if (qemuSshKeyPath) {
          await executeSSH(config.targetConnectionId, nodeIp, `chmod 644 "${qemuSshKeyPath}" 2>/dev/null`)
        }

        await appendLog(jobId, `VM config written with ${bootMethod} drive args`, "success")

        // ── Phase 5: Start VM (downtime ends when VM boots) ──
        const downtimeStart = Date.now()
        await appendLog(jobId, `Starting VM ${targetVmid} (${bootMethod} backend + cache=writeback)...`, "info")

        await pveFetch<any>(
          pveConn,
          `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/status/start`,
          { method: "POST" }
        )

        // Wait for VM to be running
        await new Promise(r => setTimeout(r, 8000))
        const vmStatus = await pveFetch<any>(
          pveConn,
          `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/status/current`
        )

        if (vmStatus?.status !== "running") {
          // Check QEMU logs for error
          const logResult = await executeSSH(config.targetConnectionId, nodeIp,
            `tail -20 /var/log/pve/qemu-server/${targetVmid}.log 2>/dev/null | grep -i 'error\\|failed\\|abort' | tail -3`)
          const qemuLog = logResult.output?.trim() || "(no error in logs)"
          await appendLog(jobId, `VM failed to start (status: ${vmStatus?.status}). QEMU log: ${qemuLog}`, "error")

          // Try NBD fallback if we were on SSHFS
          if (bootMethod === "sshfs" && ndbSocketPaths.length === 0) {
            await appendLog(jobId, "Retrying with NBD bridge fallback...", "warn")
            // Set up NBD
            await executeSSH(config.targetConnectionId, nodeIp, "modprobe nbd max_part=0 2>/dev/null")
            let nbdFallbackOk = true
            const nbdFallbackParts: string[] = []
            for (let di = 0; di < vmConfig.disks.length; di++) {
              const disk = vmConfig.disks[di]
              const diskP = useVmdkFormat ? disk.relativePath : disk.relativePath.replace(/\.vmdk$/, "-flat.vmdk")
              const mp = sshfsMountedDatastores.get(disk.datastoreName) || sshfsMountPath
              const fusePath = `${mp}/${diskP}`
              const sockPath = `/tmp/proxcenter-nbd-${jobId}-${di}.sock`

              await executeSSH(config.targetConnectionId, nodeIp, `fuser -k "${sockPath}" 2>/dev/null; rm -f "${sockPath}"`)
              const nbdStartResult = await executeSSH(config.targetConnectionId, nodeIp,
                qemuNbdServeCommand(sockPath, bootDiskFormat, fusePath))
              await new Promise(r => setTimeout(r, 1000))
              const sockExists = await executeSSH(config.targetConnectionId, nodeIp, `test -S "${sockPath}" && echo EXISTS`)
              if (nbdStartResult.success && sockExists.output?.includes("EXISTS")) {
                ndbSocketPaths.push(sockPath)
                const driveId = `nbd-disk${di}`
                const driveSpec = `file.driver=nbd,file.path=${sockPath},format=raw,if=none,id=${driveId},cache=writeback,aio=threads`
                // Same boot-disk rule as the SSHFS -args builder above: sata0
                // guests (Windows / OVMF, #653) boot from the q35 AHCI.
                const deviceSpec = diskBus === "scsi" && !(di === 0 && pveParams.bootDiskSlot === "sata0")
                  ? `scsi-hd,bus=scsihw0.0,scsi-id=${di},lun=0,drive=${driveId},bootindex=${di}`
                  : `ide-hd,drive=${driveId},bus=ide.${Math.floor(di / 2)},unit=${di % 2},bootindex=${di}`
                nbdFallbackParts.push(`-drive ${driveSpec}`)
                nbdFallbackParts.push(`-device ${deviceSpec}`)
              } else {
                nbdFallbackOk = false
                break
              }
            }

            if (nbdFallbackOk && nbdFallbackParts.length > 0) {
              const nbdArgs = scsiControllerArgs + nbdFallbackParts.join(" ")
              const nbdEscaped = nbdArgs.replaceAll("'", "'\\''")
              await executeSSH(config.targetConnectionId, nodeIp,
                `sed -i '/^args:/d' "${confPath}" && echo 'args: ${nbdEscaped}' >> "${confPath}"`)
              bootMethod = "nbd"
              await pveFetch<any>(pveConn,
                `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/status/start`,
                { method: "POST" })
              await new Promise(r => setTimeout(r, 8000))
              const vmStatus2 = await pveFetch<any>(pveConn,
                `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/status/current`)
              if (vmStatus2?.status === "running") {
                await appendLog(jobId, `VM ${targetVmid} STARTED via NBD bridge - DOWNTIME ENDS`, "success")
              } else {
                throw new Error("VM failed to start with all boot methods (SSHFS + NBD). Check QEMU logs on the Proxmox node.")
              }
            } else {
              throw new Error("VM failed to start and NBD fallback also failed. Check QEMU logs on the Proxmox node.")
            }
          } else {
            throw new Error(`VM failed to start via ${bootMethod}. Check QEMU logs: tail /var/log/pve/qemu-server/${targetVmid}.log`)
          }
        } else {
          const downtimeSec = Math.round((Date.now() - downtimeStart) / 1000)
          await appendLog(jobId, `VM ${targetVmid} STARTED via ${bootMethod} - DOWNTIME ENDS (${downtimeSec}s)`, "success")
          await appendLog(jobId, `VM is running on ${bootMethod}-backed storage with writeback cache`, "info")
        }

        // ── Phase 6: drive-mirror to copy data from remote to local volumes ──
        await appendLog(jobId, "Starting live storage migration (drive-mirror)...", "info")
        await updateJob(jobId, "transferring", { progress: 5, currentStep: "drive_mirror" })

        // Helper: send HMP command to running QEMU VM via Proxmox monitor API
        // Send HMP command to QEMU via "qm monitor" over SSH (API monitor endpoint is root-only)
        async function qmMonitorCmd(command: string): Promise<{ success: boolean, output: string }> {
          const safeCmd = command.replaceAll("'", "'\\''")
          const result = await executeSSH(config.targetConnectionId, nodeIp,
            `echo '${safeCmd}' | qm monitor ${targetVmid} 2>&1`)
          if (!result.success) {
            return { success: false, output: result.error || "" }
          }
          // qm monitor outputs "Entering QEMU Monitor...\n<output>\n" — strip the header
          const output = (result.output || "").replace(/^Entering.*?Monitor[^\n]*\n?/i, "").trim()
          return { success: true, output }
        }

        // Start drive-mirror for each disk
        const mirrors: { driveId: string, diskTotal: number, diskIndex: number }[] = []

        for (let di = 0; di < vmConfig.disks.length; di++) {
          const driveId = bootMethod === "nbd" ? `nbd-disk${di}` : `sshfs-disk${di}`
          const targetPath = localVolumes[di].devicePath
          const diskTotal = vmConfig.disks[di].capacityBytes

          await appendLog(jobId, `drive-mirror: ${driveId} -> ${targetPath} (${(diskTotal / 1073741824).toFixed(1)} GB)`, "info")

          // Verify drive exists in QEMU block graph
          const blockInfo = await qmMonitorCmd("info block")
          if (!blockInfo.output.includes(driveId)) {
            const drives = blockInfo.output.split("\n").filter(l => l.includes(":") && !l.includes("Removable")).map(l => l.trim().split(":")[0])
            await appendLog(jobId, `drive '${driveId}' not found. Available: ${drives.slice(0, 10).join(", ")}`, "warn")
            throw new Error(`Drive ${driveId} not found in QEMU block graph`)
          }

          // Start drive-mirror: -n = reuse existing target, -f = skip size check
          let mirrorStarted = false
          for (const cmd of [`drive_mirror -n -f ${driveId} ${targetPath} raw`, `drive_mirror -n ${driveId} ${targetPath} raw`]) {
            await appendLog(jobId, `drive-mirror cmd: ${cmd}`, "info")
            const mirrorResult = await qmMonitorCmd(cmd)
            await appendLog(jobId, `drive-mirror response: ${mirrorResult.output.substring(0, 200)}`, "info")
            if (mirrorResult.success && !mirrorResult.output.toLowerCase().includes("error")) {
              // Set speed to unlimited
              await qmMonitorCmd(`block_job_set_speed ${driveId} 0`)
              // Verify job started
              await new Promise(r => setTimeout(r, 1500))
              const jobsCheck = await qmMonitorCmd("info block-jobs")
              await appendLog(jobId, `block-jobs: ${jobsCheck.output.substring(0, 200)}`, "info")
              if (jobsCheck.output.includes(driveId)) {
                mirrorStarted = true
                mirrors.push({ driveId, diskTotal, diskIndex: di })
                await appendLog(jobId, `drive-mirror started: ${driveId}`, "success")
                break
              }
              // Wait a bit more
              await new Promise(r => setTimeout(r, 3000))
              const jobsCheck2 = await qmMonitorCmd("info block-jobs")
              if (jobsCheck2.output.includes(driveId)) {
                mirrorStarted = true
                mirrors.push({ driveId, diskTotal, diskIndex: di })
                await appendLog(jobId, `drive-mirror started (delayed): ${driveId}`, "success")
                break
              }
            } else {
              await appendLog(jobId, `drive-mirror attempt failed: ${mirrorResult.output.substring(0, 200)}`, "warn")
            }
          }

          if (!mirrorStarted) {
            throw new Error(`drive-mirror failed to start for ${driveId}. This can happen if QEMU cannot write to the target device.`)
          }
        }

        // ── Phase 7: Poll drive-mirror progress until all mirrors are ready ──
        const MIRROR_TIMEOUT = 7200000 // 2h
        const PAUSE_PIVOT_AFTER_MS = 60000 // 60s at 100% before pause-pivot
        const readyDrives = new Set<string>()
        const at100Since = new Map<string, number>() // driveId -> timestamp
        const mirrorStart = Date.now()
        let lastProgressLog = 0

        while (Date.now() - mirrorStart < MIRROR_TIMEOUT) {
          if (isCancelled(jobId)) {
            for (const m of mirrors) await qmMonitorCmd(`block_job_cancel ${m.driveId}`)
            throw new Error("Migration cancelled")
          }
          await new Promise(r => setTimeout(r, 2000))

          const jobsResult = await qmMonitorCmd("info block-jobs")
          if (!jobsResult.success) continue

          let allNear100 = true

          for (const mirror of mirrors) {
            if (readyDrives.has(mirror.driveId)) continue

            // Check if drive is no longer in block-jobs (completed or errored)
            if (!jobsResult.output.includes(mirror.driveId)) {
              const elapsed = Date.now() - mirrorStart
              if (elapsed < 10000) { allNear100 = false; continue }
              readyDrives.add(mirror.driveId)
              continue
            }

            // Check if this drive is "ready" (mirror synced, waiting for pivot)
            const readyMatch = new RegExp(`${mirror.driveId.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*ready`, "i")
            if (readyMatch.test(jobsResult.output)) {
              readyDrives.add(mirror.driveId)
              continue
            }

            // Parse progress: "Completed 123456789 of 987654321 bytes"
            const progressMatch = jobsResult.output.match(
              new RegExp(`${mirror.driveId.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*?Completed\\s+(\\d+)\\s+of\\s+(\\d+)`)
            )
            if (progressMatch) {
              const done = Number.parseInt(progressMatch[1], 10)
              const total = Number.parseInt(progressMatch[2], 10)
              if (total > 0 && done >= total * 0.995) {
                if (!at100Since.has(mirror.driveId)) at100Since.set(mirror.driveId, Date.now())
              } else {
                at100Since.delete(mirror.driveId)
                allNear100 = false
              }
            } else {
              allNear100 = false
            }
          }

          // Update overall progress
          const totalBytes = mirrors.reduce((s, m) => s + m.diskTotal, 0)
          let totalDone = 0
          for (const mirror of mirrors) {
            if (readyDrives.has(mirror.driveId)) {
              totalDone += mirror.diskTotal
            } else {
              const pm = jobsResult.output.match(
                new RegExp(`${mirror.driveId.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*?Completed\\s+(\\d+)`)
              )
              if (pm) totalDone += Number.parseInt(pm[1], 10)
            }
          }
          const overallPct = totalBytes > 0 ? Math.min(Math.round((totalDone / totalBytes) * 95), 95) : 0
          const elapsed = (Date.now() - mirrorStart) / 1000
          const speedBps = elapsed > 0 ? totalDone / elapsed : 0
          const speedStr = speedBps > 1048576 ? `${(speedBps / 1048576).toFixed(1)} MB/s` : `${(speedBps / 1024).toFixed(0)} KB/s`

          await updateJob(jobId, "transferring", {
            bytesTransferred: BigInt(totalDone),
            totalBytes: BigInt(totalBytes),
            transferSpeed: `Mirror: ${speedStr}`,
            progress: overallPct,
          })

          // Log progress every 10s
          if (Date.now() - lastProgressLog >= 10000) {
            for (const mirror of mirrors) {
              if (readyDrives.has(mirror.driveId)) continue
              const pm = jobsResult.output.match(
                new RegExp(`${mirror.driveId.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*?Completed\\s+(\\d+)\\s+of\\s+(\\d+)`)
              )
              if (pm) {
                const done = Number.parseInt(pm[1], 10)
                const total = Number.parseInt(pm[2], 10)
                const pct = total > 0 ? (done * 100 / total).toFixed(1) : "0"
                const spd = elapsed > 0 ? done / (1048576 * elapsed) : 0
                await appendLog(jobId, `disk${mirror.diskIndex}: ${pct}% (${spd.toFixed(0)} MB/s)`, "info")
              }
            }
            lastProgressLog = Date.now()
          }

          // Pause-pivot-resume: FUSE/SSHFS can't track dirty blocks, so mirrors
          // never become "ready". When all disks are at ~100% for PAUSE_PIVOT_AFTER_MS,
          // pause the VM (freeze CPUs), let mirrors catch up, pivot, then resume.
          const driveIdsSet = new Set(mirrors.map(m => m.driveId))
          const notReady = new Set([...driveIdsSet].filter(d => !readyDrives.has(d)))
          if (notReady.size > 0 && allNear100 && at100Since.size > 0) {
            const oldest100 = Math.min(...Array.from(at100Since.values()))
            if (Date.now() - oldest100 > PAUSE_PIVOT_AFTER_MS) {
              await appendLog(jobId, "All disks at 100% but not 'ready' - using pause-pivot-resume...", "info")
              await appendLog(jobId, "Pausing VM for atomic pivot (~1-2s)...", "warn")

              // Step 1: Pause VM (HMP "stop" = freeze CPUs, NOT qm stop!)
              await qmMonitorCmd("stop")
              await new Promise(r => setTimeout(r, 1000))

              // Step 2: Wait for mirrors to catch up (no new I/O since CPUs frozen)
              const readyAfterPause = new Set(readyDrives)
              for (let wait = 0; wait < 10; wait++) {
                await new Promise(r => setTimeout(r, 1000))
                const jobs2 = await qmMonitorCmd("info block-jobs")
                if (jobs2.success) {
                  for (const mirror of mirrors) {
                    if (readyAfterPause.has(mirror.driveId)) continue
                    if (!jobs2.output.includes(mirror.driveId)) {
                      readyAfterPause.add(mirror.driveId)
                    } else {
                      const readyRe = new RegExp(`${mirror.driveId.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*ready`, "i")
                      if (readyRe.test(jobs2.output)) readyAfterPause.add(mirror.driveId)
                    }
                  }
                }
                if (readyAfterPause.size >= driveIdsSet.size) break
              }

              // Step 3: Pivot all drives
              let pivotOk = true
              for (const mirror of mirrors) {
                const pivotResult = await qmMonitorCmd(`block_job_complete ${mirror.driveId}`)
                if (!pivotResult.success && pivotResult.output.toLowerCase().includes("not ready")) {
                  await appendLog(jobId, `${mirror.driveId}: pivot failed (not ready) - cancelling`, "warn")
                  await qmMonitorCmd(`block_job_cancel ${mirror.driveId}`)
                  pivotOk = false
                }
              }

              // Step 4: Wait for pivots
              await new Promise(r => setTimeout(r, 2000))
              const jobs3 = await qmMonitorCmd("info block-jobs")
              const remaining = mirrors.filter(m => jobs3.output.includes(m.driveId))
              if (remaining.length > 0) {
                await new Promise(r => setTimeout(r, 5000))
              }

              // Step 5: Resume VM
              await qmMonitorCmd("cont")

              if (pivotOk) {
                const totalGB = mirrors.reduce((s, m) => s + m.diskTotal, 0) / 1073741824
                const mirrorElapsed = Math.round((Date.now() - mirrorStart) / 1000)
                await appendLog(jobId, `Pause-pivot-resume complete! ${totalGB.toFixed(1)} GB in ${mirrorElapsed}s - VM resumed on local storage`, "success")
              } else {
                await appendLog(jobId, "Pivot during pause partially failed - VM resumed but some disks may still be on remote storage", "warn")
              }
              break
            }
          }

          // Check if all drives are ready (normal case - non-FUSE backends)
          if (readyDrives.size >= driveIdsSet.size) {
            // All ready - pivot atomically
            await appendLog(jobId, "All mirrors synced - pivoting to local storage...", "info")
            for (const mirror of mirrors) {
              const pivotResult = await qmMonitorCmd(`block_job_complete ${mirror.driveId}`)
              if (!pivotResult.success) {
                await appendLog(jobId, `Warning: pivot ${mirror.driveId} failed: ${pivotResult.output.substring(0, 150)}`, "warn")
              }
            }
            // Wait for pivots to complete
            await new Promise(r => setTimeout(r, 3000))
            const jobsFinal = await qmMonitorCmd("info block-jobs")
            const remainingFinal = mirrors.filter(m => jobsFinal.output.includes(m.driveId))
            if (remainingFinal.length > 0) await new Promise(r => setTimeout(r, 5000))

            const totalGB = mirrors.reduce((s, m) => s + m.diskTotal, 0) / 1073741824
            const mirrorElapsed = Math.round((Date.now() - mirrorStart) / 1000)
            await appendLog(jobId, `All pivots complete - VM on local storage (${totalGB.toFixed(1)} GB in ${mirrorElapsed}s)`, "success")
            break
          }
        }

        // Check for mirror timeout
        if (Date.now() - mirrorStart >= MIRROR_TIMEOUT) {
          for (const mirror of mirrors) await qmMonitorCmd(`block_job_cancel ${mirror.driveId}`)
          throw new Error("drive-mirror timed out after 2 hours")
        }

        // ── Phase 8: Reconfigure VM with proper local disk lines ──
        await appendLog(jobId, "Reconfiguring VM with local disk references...", "info")

        // Stop VM briefly to reconfigure
        await pveFetch<any>(pveConn,
          `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/status/stop`,
          { method: "POST" })
        // Wait for VM to stop
        for (let wait = 0; wait < 30; wait++) {
          await new Promise(r => setTimeout(r, 2000))
          const st = await pveFetch<any>(pveConn,
            `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/status/current`)
          if (st?.status === "stopped") break
        }

        // ── UEFI fallback bootloader injection ──
        // Fresh efidisk0 has no NVRAM boot entries, so OVMF only finds the bootloader if
        // it lives at the UEFI removable/fallback path \EFI\Boot\bootx64.efi. Windows stores
        // bootmgfw.efi under \EFI\Microsoft\Boot\ and doesn't always create the fallback copy.
        // Copy it now (while VM is stopped) so the guest boots without needing NVRAM.
        if (pveParams.bios === "ovmf" && localTargets[0]?.isFileBased && localVolumes[0]) {
          await appendLog(jobId, "Ensuring UEFI fallback bootloader is present on EFI partition...", "info")
          const bootDiskPath = localVolumes[0].devicePath
          const injectScript = buildUefiInjectScript(bootDiskPath)
          const injectResult = await executeSSH(config.targetConnectionId, nodeIp, injectScript)
          const out = injectResult.output || ""
          if (out.includes("INJECT_RESULT=WINDOWS_INJECTED")) {
            await appendLog(jobId, "Windows UEFI fallback bootloader installed (\\EFI\\Boot\\bootx64.efi)", "success")
          } else if (out.includes("INJECT_RESULT=ALREADY_PRESENT")) {
            await appendLog(jobId, "UEFI fallback bootloader already present, no injection needed", "info")
          } else if (out.includes("INJECT_RESULT=NO_BOOTLOADER")) {
            await appendLog(jobId, "⚠ No recognized bootloader found on EFI partition — VM may not boot", "warn")
          } else if (out.includes("INJECT_RESULT=NO_EFI_PART")) {
            await appendLog(jobId, "⚠ No EFI system partition found on disk 0 — VM may not boot if it expects one", "warn")
          } else {
            await appendLog(jobId, `⚠ UEFI bootloader injection skipped: ${out.split('\n').find(l => l.startsWith('INJECT_RESULT=')) || out.substring(0, 150)}`, "warn")
          }
        }

        // Remove args: via direct config edit — PVE API forbids non-root tokens from setting/deleting 'args'.
        await executeSSH(config.targetConnectionId, nodeIp,
          `sed -i '/^args:/d' "${confPath}"`)

        // When the source controller is SCSI but the guest cannot boot from it,
        // attach the boot disk as SATA instead. The sata0 decision now comes from
        // pveParams.bootDiskSlot: OVMF guests (the firmware cannot enumerate an
        // LSI controller) and Windows guests (no boot-start VirtIO/LSI driver in
        // an untouched guest, #653). Data disks stay on SCSI for performance.
        const forceSataForBoot = pveParams.bootDiskSlot === "sata0" && diskBus === "scsi"
        if (forceSataForBoot) {
          await appendLog(jobId, "Attaching boot disk as SATA (firmware or guest cannot boot from the SCSI controller without drivers)", "info")
        }
        const slotPerDisk: string[] = []
        for (let di = 0; di < localVolumes.length; di++) {
          let slot: string
          if (forceSataForBoot && di === 0) slot = "sata0"
          else if (forceSataForBoot) slot = `scsi${di - 1}`
          else slot = diskBus === "scsi" ? `scsi${di}` : `sata${di}`
          slotPerDisk.push(slot)
        }

        // Attach all disks + boot order atomically in a single PVE API PUT (replaces previous per-disk PUTs).
        const reconfigBody = new URLSearchParams()
        for (let di = 0; di < localVolumes.length; di++) {
          reconfigBody.set(slotPerDisk[di], `${localVolumes[di].volumeId}${diskDriveOpts(di, slotPerDisk[di])}`)
        }
        reconfigBody.set('boot', `order=${slotPerDisk[0]}`)
        await pveSetVmConfig(pveConn, config.targetNode, targetVmid!, reconfigBody)
        // SSHFS Boot does an atomic grouped PUT instead of per-disk
        // calls through attachBlockDisk(), so we must mark the entries
        // here ourselves. Without this, a failure further down (e.g.
        // the VM restart at status/start) would have the catch-path
        // cleanup pvesm-free volumes that are already in qm config.
        for (const vol of localVolumes) {
          const entry = allocatedVolumes.find(v => v.volumeId === vol.volumeId)
          if (entry) entry.attached = true
        }
        for (let di = 0; di < localVolumes.length; di++) {
          await appendLog(jobId, `Disk ${di + 1} attached as ${slotPerDisk[di]} (${localVolumes[di].volumeId})`, "success")
        }

        // Restart VM — always restart for SSHFS Boot (VM was running before reconfiguration)
        await appendLog(jobId, "Restarting VM with local disks...", "info")
        await pveFetch<any>(pveConn,
          `/nodes/${encodeURIComponent(config.targetNode)}/qemu/${targetVmid}/status/start`,
          { method: "POST" })
        await appendLog(jobId, "VM restarted on local storage", "success")

        // ── Phase 9: Cleanup ──
        // Remove deployed SSH key from ESXi
        if (qemuSshKeyPath && !esxiKeyRaw && esxiPass) {
          const pubKeyResult = await executeSSH(config.targetConnectionId, nodeIp, `cat "${tmpKeyPath}.pub" 2>/dev/null`)
          const pubKey = pubKeyResult.output?.trim()
          if (pubKey) {
            // The first 40 characters of the key body: unique enough to match only this key.
            const keyMaterial = pubKey.split(/\s+/)[1]?.substring(0, 40) || ""
            const esxiSshOpts2 = `${esxiStrictSshOptions(esxiKnownHostsFile)} -o LogLevel=ERROR -o HostKeyAlgorithms=+ssh-rsa,ssh-ed25519 -o KexAlgorithms=+diffie-hellman-group14-sha1,diffie-hellman-group14-sha256 -o PreferredAuthentications=keyboard-interactive,password`
            if (keyMaterial) await executeSSH(config.targetConnectionId, nodeIp,
              sshpassEsxiCommand(esxiSshOpts2, esxiSshPort, esxiSshUser, esxiHost, authorizedKeysRevokeCommand(esxiSshUser, keyMaterial, "CLEANED")),
              undefined, { stdin: esxiPasswordStdin(esxiPass) })
          }
        }
        // Remove temp key from PVE node
        await executeSSH(config.targetConnectionId, nodeIp, `rm -f "${tmpKeyPath}" "${tmpKeyPath}.pub"`)
        // Kill NBD servers
        for (const sockPath of ndbSocketPaths) {
          await executeSSH(config.targetConnectionId, nodeIp, `fuser -k "${sockPath}" 2>/dev/null; rm -f "${sockPath}"`)
        }
        // Restore AppArmor
        if (bootMethod === "sshfs") {
          await executeSSH(config.targetConnectionId, nodeIp,
            `aa-enforce /etc/apparmor.d/usr.bin.kvm 2>/dev/null`)
        }

        // Unmap RBD devices
        for (const vol of allocatedVolumes) {
          if (vol.rbdMapped) {
            await executeSSH(config.targetConnectionId, nodeIp, `rbd unmap "${vol.devicePath}" 2>/dev/null`).catch(() => {})
          }
        }

        await appendLog(jobId, "SSHFS Boot migration cleanup complete", "success")
      }

    } else if (isLive) {
      // ── Live mode: vmkfstools clone on ESXi → SSH dd to PVE → power off → convert/import ──
      // ESXi locks -flat.vmdk files (VMFS lock) when VM runs — both HTTPS /folder/ (HTTP 500)
      // and dd (Device or resource busy) fail. vmkfstools -i uses the VMFS API to clone even
      // locked disks. We clone to a temp file on the ESXi datastore, then SSH dd the clone
      // (which is unlocked) to the PVE node. This gives crash-consistent copy with downtime
      // limited to convert + import + boot.

      if (!esxiSshAvailable) {
        throw new Error("Live migration requires SSH to be configured on the ESXi connection. ESXi locks VMDK files while VMs run — SSH is needed to run vmkfstools clone on the host.")
      }

      // Phase 0: Create snapshot — makes base VMDK read-only so vmkfstools can clone it
      await appendLog(jobId, "Creating snapshot on ESXi (base disk becomes read-only)...", "info")
      try {
        await soapCreateSnapshot(soapSession!, config.sourceVmId, "proxcenter-live-mig", "ProxCenter live migration - do not delete manually")
        await appendLog(jobId, "Snapshot created", "success")
      } catch (snapErr: any) {
        throw new Error(`Failed to create ESXi snapshot (required for live migration): ${snapErr.message}`)
      }

      await appendLog(jobId, "Cloning disks on ESXi via vmkfstools (VM stays running)...", "info")

      // Phase 1: Clone + download/stream all disks while VM runs
      // The block volume streamed for disk i, or null when disk i goes to a
      // file-based storage (downloaded now, converted and adopted in phase 3).
      const liveBlockVolumes: (AllocatedVolume | null)[] = []
      try {
        for (let i = 0; i < vmConfig.disks.length; i++) {
          await updateJob(jobId, "transferring", { currentDisk: i })
          if (diskTarget(i).isFileBased) {
            await downloadDiskViaSsh(i, vmConfig.disks[i], true)
            liveBlockVolumes.push(null)
          } else {
            // Block storage: allocate + stream directly to device
            const vol = await allocateBlockVolume(i)
            liveBlockVolumes.push(vol)
            await streamDiskViaSshToBlock(i, vmConfig.disks[i], vol.devicePath, true)
          }
          if (isCancelled(jobId)) throw new Error("Migration cancelled")
        }
      } finally {
        // Always remove snapshot after cloning (even on failure)
        await appendLog(jobId, "Removing ESXi snapshot...", "info")
        // Bounded on purpose: the very next phase powers the source off and
        // starts counting downtime, so this must not inherit the multi-hour
        // budget a warm delta pass needs (nothing here waits on the merge).
        await soapRemoveAllSnapshots(soapSession!, config.sourceVmId, { timeoutMs: SNAPSHOT_REMOVE_TERMINAL_TIMEOUT_MS }).catch((e: any) => {
          void appendLog(jobId, `Warning: failed to remove snapshot: ${e.message}`, "warn")
        })
      }

      // Phase 2: Power off source VM (downtime starts here)
      const downtimeStart = Date.now()
      await appendLog(jobId, "All disks transferred - powering off source VM (downtime starts now)...", "warn")
      await powerOffSourceVm(jobId, soapSession!, config.sourceVmId)

      // Phase 3: Import/attach disks, each according to its own storage: a
      // file-based disk is converted + imported from the storage temp path, a
      // block disk was already streamed and is just attached.
      if (liveBlockVolumes.some(v => v === null)) await appendLog(jobId, "Converting and importing disks to Proxmox...")
      if (liveBlockVolumes.some(v => v !== null)) await appendLog(jobId, "Attaching pre-streamed volumes to VM...")
      for (let i = 0; i < vmConfig.disks.length; i++) {
        const progressBase = 70 + Math.round((i / vmConfig.disks.length) * 25)
        await updateJob(jobId, "transferring", { currentDisk: i, progress: progressBase })
        const vol = liveBlockVolumes[i]
        if (vol) {
          await attachBlockDisk(i, vol.volumeId)
        } else {
          await convertAndImportDisk(i)
          if (isCancelled(jobId)) throw new Error("Migration cancelled")
        }
      }

      const downtimeSec = Math.round((Date.now() - downtimeStart) / 1000)
      const downtimeMin = Math.floor(downtimeSec / 60)
      const downtimeRemSec = downtimeSec % 60
      await appendLog(jobId, `Source VM downtime: ${downtimeMin > 0 ? `${downtimeMin}m ${downtimeRemSec}s` : `${downtimeSec}s`}`, "info")
    } else if (useSSHFS) {
      // ── Offline mode with SSHFS: mount ESXi datastore → convert/stream directly ──
      // No download step — qemu-img reads from SSHFS mount, writes to local storage
      for (let i = 0; i < vmConfig.disks.length; i++) {
        await updateJob(jobId, "transferring", { currentDisk: i, progress: Math.round((i / vmConfig.disks.length) * 100) })

        // Set sshfsMountPath to the correct mount for this disk's datastore
        const diskDs = vmConfig.disks[i].datastoreName
        if (sshfsMountedDatastores.has(diskDs)) {
          sshfsMountPath = sshfsMountedDatastores.get(diskDs)!
        }

        if (diskTarget(i).isFileBased) {
          // File-based storage: qemu-img convert directly from SSHFS mount into the
          // storage's images/<vmid> dir, then adopt by rename (#292)
          await transferDiskViaSshfs(i, vmConfig.disks[i])
        } else {
          // Block storage: dd from SSHFS mount directly to pre-allocated block device
          const vol = await allocateBlockVolume(i)
          await streamDiskViaSshfsToBlock(i, vmConfig.disks[i], vol.devicePath)
          if (isCancelled(jobId)) throw new Error("Migration cancelled")
          await attachBlockDisk(i, vol.volumeId)
        }
        await updateJob(jobId, "transferring", {
          currentDisk: i + 1,
          progress: Math.round(((i + 1) / vmConfig.disks.length) * 100),
        })
      }
    } else {
      // ── Offline mode with HTTPS: VM already powered off → download → convert → import ──
      for (let i = 0; i < vmConfig.disks.length; i++) {
        await updateJob(jobId, "transferring", { currentDisk: i, progress: Math.round((i / vmConfig.disks.length) * 100) })
        const isVsanDs = vmConfig.disks[i].datastoreName.toLowerCase().includes('vsan')
        if (isVsanDs) {
          throw new Error(`vSAN datastores require SSHFS transfer mode. Please select "SSHFS" or "Auto" transfer mode in the migration settings.`)
        }

        if (diskTarget(i).isFileBased) {
          // File-based storage: download to storage path → convert → adopt by rename (#292)
          await downloadDisk(i, vmConfig.disks[i])
          if (isCancelled(jobId)) throw new Error("Migration cancelled")
          await convertAndImportDisk(i)
        } else {
          // Block storage: allocate volume → stream directly to device (no temp files)
          const vol = await allocateBlockVolume(i)
          await streamDiskToBlock(i, vmConfig.disks[i], vol.devicePath)
          if (isCancelled(jobId)) throw new Error("Migration cancelled")
          await attachBlockDisk(i, vol.volumeId)
        }
        await updateJob(jobId, "transferring", {
          currentDisk: i + 1,
          progress: Math.round(((i + 1) / vmConfig.disks.length) * 100),
        })
      }
    }

    } finally {
      // Always unmount SSHFS (even on error during transfer)
      if (useSSHFS) {
        const mountPaths = Array.from(sshfsMountedDatastores.values())
        for (let mi = 0; mi < mountPaths.length; mi++) {
          const origMountPath = sshfsMountPath
          sshfsMountPath = mountPaths[mi]
          await unmountSshfs()
          sshfsMountPath = origMountPath
        }
      }
    }

    if (isCancelled(jobId)) throw new Error("Migration cancelled")

    // ── STEP 4: Configure VM ──
    // (Skipped for sshfs_boot - disk attachment and boot order handled in Phase 8)
    if (!isSshfsBoot) {
      await updateJob(jobId, "configuring", { progress: 90 })
      await appendLog(jobId, "Configuring VM (boot order, agent)...")

      // Set boot order — same slot the attach helpers used for disk 0.
      const finalBootSlot = pveParams.bootDiskSlot
      await pveSetVmConfig(pveConn, config.targetNode, targetVmid!, new URLSearchParams({ boot: `order=${finalBootSlot}` }))

      // For Windows VMs: advise on post-migration driver work. The boot disk is
      // on SATA (inbox boot-start AHCI driver — Windows has no LSI driver and
      // VirtIO is never boot-start in an untouched guest, #653) and the e1000
      // NIC uses the inbox driver, so the VM comes up. Data disks sit on VirtIO
      // SCSI and appear once the virtio-win drivers are installed.
      if (isWindowsVm(vmConfig)) {
        await appendLog(jobId, `Windows VM detected - boot disk on SATA + e1000 NIC (built-in Windows drivers). Install VirtIO drivers from the virtio-win ISO afterwards for better disk/network performance and to bring up any VirtIO SCSI data disks.`, "warn")
      }

      await appendLog(jobId, "VM configuration complete", "success")

      // ── STEP 5: Optionally start ──
      if (config.startAfterMigration) {
        await appendLog(jobId, "Starting VM on Proxmox...")
        await startMigratedVm({ conn: pveConn, node: config.targetNode, vmid: targetVmid!, log: (m, l) => appendLog(jobId, m, l), startedMessage: "VM started" })
      }
    }

    // ── STEP 6: Optional qcow2 conversion (#595) ──
    // After the disks are attached and after the optional start (SSHFS Boot
    // always restarts the VM above): on a running VM PVE does move_disk as a
    // live drive-mirror, no extra downtime. The helper gates itself (opt-in,
    // storage default format, free space) and NEVER throws: a conversion
    // problem leaves the disks raw, not the migration failed.
    await convertDisksToQcow2({
      enabled: config.convertDisksToQcow2 === true,
      conn: pveConn, node: config.targetNode, vmid: targetVmid!,
      targetStorage: config.targetStorage, volumes: allocatedVolumes,
      log: (m, l) => appendLog(jobId, m, l),
      setPhase: p => updateJob(jobId, "converting_disks", { progress: p }),
    })

    // ── DONE ──
    const totalCapacity = vmConfig.disks.reduce((sum, d) => sum + d.capacityBytes, 0)
    await updateJob(jobId, "completed", {
      progress: 100,
      bytesTransferred: BigInt(totalCapacity),
      totalBytes: BigInt(totalCapacity),
    })
    // Non-fatal: a failing log append after the terminal write must not throw
    // us into the catch, which would flip a completed job to "failed" (#608).
    await appendLog(jobId, `Migration completed successfully! VM ${targetVmid} is ready on ${config.targetNode}.`, "success").catch(() => {})

    // Audit
    const { audit } = await import("@/lib/audit")
    await audit({
      action: "create",
      category: "migration",
      resourceType: "vm",
      resourceId: String(targetVmid),
      resourceName: vmConfig.name,
      details: {
        source: `ESXi ${esxiConn.name}/${config.sourceVmId}`,
        target: `${config.targetNode}/${config.targetStorage}`,
      },
      status: "success",
    })
  } catch (err: any) {
    const errorMsg = err?.message || String(err)
    // Terminal status first, and nothing may prevent it — a throwing appendLog
    // or DB hiccup here would leave the row non-terminal forever (#608). The
    // cleanup below must also run even if these writes fail.
    // A cancelled job stays "cancelled": the cancel route wrote it, this run
    // used to overwrite it with "failed".
    const cancelled = isCancelled(jobId)
    await updateJob(jobId, cancelled ? "cancelled" : "failed", { error: errorMsg }).catch(() => {})
    // A cancel is not a failure of the migration: the journal says what happened.
    await appendLog(jobId, cancelled ? "Migration cancelled" : `Migration failed: ${errorMsg}`, cancelled ? "warn" : "error").catch(() => {})

    // Cleanup: remove temp files on Proxmox node
    try {
      const nodeIp = await getNodeSshEndpointForMigration(prisma, config.targetConnectionId, config.targetNode,
        (await getConnectionById(config.targetConnectionId)).baseUrl)
      // Clean temp files on the storage paths (one per file-based target storage)
      for (const storageTempDir of storageTempDirs) {
        await executeSSH(config.targetConnectionId, nodeIp,
          `rm -f ${shellEscape(storageTempDir)}/proxcenter-mig-${jobId}-disk*.vmdk ${shellEscape(storageTempDir)}/proxcenter-mig-${jobId}-disk*.qcow2 ${shellEscape(storageTempDir)}/proxcenter-mig-${jobId}-disk*.raw`)
      }
      // Clean control files (always in /tmp)
      await executeSSH(config.targetConnectionId, nodeIp,
        `rm -f /tmp/proxcenter-mig-${jobId}-disk*.pid* /tmp/proxcenter-mig-${jobId}-disk*.stats /tmp/proxcenter-mig-${jobId}-disk*.dl.sh /tmp/proxcenter-mig-${jobId}-ctrl*.pid* /tmp/proxcenter-mig-${jobId}-ctrl*.dl.sh /tmp/proxcenter-mig-${jobId}-ctrl*.progress /tmp/proxcenter-mig-${jobId}-ctrl*.stderr /tmp/proxcenter-mig-${jobId}-sshfs*.pid* /tmp/proxcenter-mig-${jobId}-sshfs*.exit /tmp/proxcenter-mig-${jobId}-sshfs*.progress /tmp/proxcenter-mig-${jobId}-sshfs*.sh /tmp/proxcenter-mig-${jobId}-sshfsblk*.pid* /tmp/proxcenter-mig-${jobId}-sshfsblk*.exit /tmp/proxcenter-mig-${jobId}-sshfsblk*.progress /tmp/proxcenter-mig-${jobId}-sshfsblk*.sh`)
      // Unmount SSHFS if still mounted (error path)
      await executeSSH(config.targetConnectionId, nodeIp,
        `fusermount -uz /tmp/proxcenter-sshfs-${jobId} 2>/dev/null; fusermount -uz /tmp/proxcenter-sshfs-${jobId}-* 2>/dev/null; rmdir /tmp/proxcenter-sshfs-${jobId}* 2>/dev/null; rm -f /tmp/proxcenter-sshfs-${jobId}.esxi-key 2>/dev/null`)
    } catch {
      // Best effort cleanup
    }

    // Targeted free of any pvesm-allocated volumes that never made it
    // into the VM config (streaming failed before attachBlockDisk). The
    // VM-level DELETE below uses destroy-unreferenced-disks=1 which
    // covers most plugins, but LVM in particular does not always
    // recognise unattached vm-<vmid>-disk-<N> volumes — leaving them as
    // orphans the user has to wipe by hand. Targeted pvesm free is
    // deterministic for the volumes we know we allocated (#312).
    //
    // We deliberately skip volumes flagged as `attached`: those are
    // already in qm config, so freeing them out from under PVE would
    // either fail (volume in use) or, worse, leave the VM pointing at a
    // missing disk. They get cleaned up by the VM DELETE just below.
    // volumesToFree also covers a volume created by an allocation that reported a
    // failure, and skips the slots whose allocation never started (#587).
    const orphans = volumesToFree(allocatedVolumes)
    if (orphans.length > 0 && config.targetConnectionId) {
      try {
        const nodeIp = await getNodeSshEndpointForMigration(prisma, config.targetConnectionId, config.targetNode,
          (await getConnectionById(config.targetConnectionId)).baseUrl)
        for (const vol of orphans) {
          if (vol.rbdMapped && vol.devicePath) {
            await executeSSH(config.targetConnectionId, nodeIp, `rbd unmap "${vol.devicePath}" 2>/dev/null`).catch(() => {})
          }
          // A `saferemove` LVM storage zeroes the volume before removing it, which
          // takes far longer than the 30 s executeSSH default. `pvesm free`
          // succeeds even when the removal fails (an LV still open by a copy),
          // so the volume is looked up again before the log says it is gone
          // (roadmap#217).
          const freed = await executeSSH(config.targetConnectionId, nodeIp,
            pvesmFreeVerifiedCommand(vol.volumeId, targetVmid!), PVESM_FREE_TIMEOUT_MS).catch((e: any) => ({ success: false, output: "", error: e?.message }))
          const freeLines = (freed.output || "").trim().split("\n")
          const verdict = freeLines.pop()?.trim()
          const freeDetail = (freeLines.join(" ").trim() || freed.error || "").trim()
          if (freed.success && verdict === "VOLUME_FREED") {
            await appendLog(jobId, `Freed orphan volume ${vol.volumeId}`, "warn")
          } else if (freed.success && verdict === "VOLUME_UNVERIFIED") {
            await appendLog(jobId, `Freed orphan volume ${vol.volumeId} (not confirmed: the storage could not be listed)`, "warn")
          } else if (verdict === "VOLUME_STILL_PRESENT") {
            const said = freeDetail ? " (" + freeDetail + ")" : ""
            await appendLog(jobId, `Could not free ${vol.volumeId}: still present after pvesm free${said}`, "warn")
          } else {
            await appendLog(jobId, `Could not free ${vol.volumeId}: ${freeDetail || (freed.output || "").trim()}`, "warn")
          }
        }
      } catch {
        // Best effort cleanup
      }
    }

    // Cleanup: only when this job actually created the VM. Before that the VMID
    // is just a reservation (or the user's pick, possibly pointing at somebody
    // else's VM), and destroying it would delete data we never wrote.
    if (vmCreated && targetVmid && config.targetConnectionId) {
      try {
        const pveConn = await getConnectionById(config.targetConnectionId)
        const disks = await destroyPveVm(pveConn, config.targetNode, targetVmid)
        await appendLog(jobId, withKeptNote(`Cleaned up partial VM ${targetVmid}`, disks), "warn")
      } catch {
        // Cleanup failed — leave for manual intervention
      }
    }
  } finally {
    if (removeEsxiSecret) await removeEsxiSecret()
    if (removeEsxiKnownHosts) await removeEsxiKnownHosts()
    // The VMID reserved for this job is either created on the cluster or unused now.
    releaseVmids(jobId)
    stopHeartbeat()
    if (soapSession) {
      await soapLogout(soapSession)
    }
    stopOperatorSignalWatch(jobId)
    cancelledJobs.delete(jobId)
    jobPrisma.delete(jobId)
  }
}
