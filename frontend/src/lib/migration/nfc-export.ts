/**
 * NFC export phase of the cold vCenter migration (#807).
 *
 * vCenter hands out one HttpNfcLease per export and streams each disk as a
 * stream-optimized VMDK that the ESXi host compresses on the fly. Two facts
 * shape this module:
 *
 * - The ceiling is per stream, not per link: one NFC stream sits around 20 to
 *   30 MB/s whatever the network offers. Disks therefore download in parallel,
 *   bounded by `concurrency` (the dialog's "Parallel disk downloads" slider),
 *   each with its own fresh lease. Per-disk leases also sidestep a vSAN quirk where the second device
 *   URL of a shared lease starts answering empty chunked 200s once the first
 *   disk has been consumed.
 * - The bytes landing on the node are compressed, so they say nothing about
 *   how far into the disk the export is. Progress comes from the position
 *   inside the disk read from the stream itself (./nfc-stream-probe), and the
 *   job counters are kept in those logical bytes so the task bar's ETA is
 *   right on thin disks. The wire figures stay in the log lines.
 *
 * A VM with a disk near or past 2 TiB cannot keep its VMDKs: nothing reads them
 * back beyond 2 TiB of compressed data. Its disks are decoded to sparse raw
 * files while they download (./nfc-stream-decode, discussion 1657).
 *
 * The downloads run as detached curl processes on the Proxmox node, polled
 * over SSH every 5 s: exit status, stream position, stall detection and a
 * keep-alive to vCenter (a lease dies after about 5 min of silence).
 */
import { executeSSH, shellEscape } from "@/lib/ssh/exec"
import { backgroundBashCommand, curlConfigQuoted, parseBackgroundPid } from "./remote-commands"
import {
  soapExportVm,
  soapExportSnapshot,
  soapWaitForNfcLease,
  soapNfcLeaseProgress,
  soapNfcLeaseComplete,
  soapNfcLeaseAbort,
} from "@/lib/vmware/soap"
import type { SoapSession, NfcLeaseDeviceUrl, EsxiVmConfig } from "@/lib/vmware/soap"
import { NfcProgressTracker, runWithConcurrency } from "./nfc-progress"
import { NFC_STREAM_PROBE_SCRIPT, probeCommand, parseNfcStreamProbe, type NfcStreamProbe } from "./nfc-stream-probe"
import {
  DECODED_DISK_EXTENSION, DECODER_CHECK_COMMAND, DECODE_CURL_OUTPUT, NFC_DECODE_SCRIPT_NAME, NFC_STREAM_DECODE_SCRIPT,
  decodeDownloadCommand, decodeFailureMessage, needsStreamDecode,
} from "./nfc-stream-decode"
import { type SshTarget } from "@/lib/ssh/node-endpoint-core"
import { nfcEndpointsOf, probeNfcEndpoints, describeColdUnreachable } from "./cold-source-reach"

export type NfcLogLevel = "info" | "success" | "warn" | "error"

/** What the export needs from the pipeline that owns the job row. */
export interface NfcJobIo {
  appendLog: (jobId: string, msg: string, level?: NfcLogLevel) => Promise<void>
  updateJob: (jobId: string, status: "transferring", extra: Record<string, unknown>) => Promise<void>
  isCancelled: (jobId: string) => boolean
}

export interface NfcExportParams {
  jobId: string
  targetConnectionId: string
  sourceVmId: string
  nodeIp: SshTarget
  /** Name of the target node, for the operator-facing messages. */
  nodeName?: string
  session: SoapSession
  /** Staging directory on the node; disks land there as disk-<n>.vmdk, or disk-<n>.nfcraw once decoded. */
  outputDir: string
  /** Source VM inspection, used for the disk capacities before the stream header confirms them. */
  sourceVmwareConfig: EsxiVmConfig | null
  /**
   * Snapshot MOR when exporting a running VM: ExportSnapshot is the only path
   * that works while the base VMDKs are locked by the running instance. Null
   * exports the powered-off VM itself with ExportVm.
   */
  snapshotMor: string | null
  /** Slice of the job's 0..100 progress that the transfer occupies. */
  band: { offset: number; scale: number }
  /** Disks downloading at once, the job's slider value already resolved and clamped. */
  concurrency: number
  /** Called with each disk once it is on the node, while others may still download; throwing stops the export. */
  onDiskReady?: (disk: { index: number; total: number; path: string }) => Promise<void>
}

const GB = 1073741824
const gb = (n: number) => (n / GB).toFixed(1)
/** Wire figures: an empty thin disk streams down to a few tens of KB, which "0.0 GB" would hide. */
const wire = (n: number) => (n < GB / 20 ? `${(n / 1048576).toFixed(1)} MB` : `${gb(n)} GB`)
const POLL_MS = 5000
const MAX_STALL_POLLS = 60 // 60 * 5 s = 5 min without growth = stalled
// Every byte is in, the node's storage is still writing them: stopping there
// would throw away days of download, so a slow flush gets an hour.
const MAX_FLUSH_POLLS = 720
const KEEPALIVE_MS = 30_000
const MIN_STREAM_BYTES = 65536
// Once curl exits, the node can stay unresponsive for a while: closing a
// multi-TB file on NFS flushes it to the server (#1021, 35 h of download lost
// to one 30 s SSH timeout). The checks after the download get a long timeout
// and a few attempts before they give up.
const FINAL_CHECK_TIMEOUT_MS = 300_000
const FINAL_CHECK_ATTEMPTS = 3
const FINAL_CHECK_RETRY_MS = 30_000
export const NFC_PROBE_SCRIPT_NAME = "nfc-probe.pl"

/**
 * Download every disk of the VM to `outputDir` and return the local paths in
 * disk order. On any failure every file is removed and the error rethrown; the
 * caller owns the files after a success.
 */
export async function runVcenterNfcExport(p: NfcExportParams, io: NfcJobIo): Promise<string[]> {
  const { jobId, session, outputDir, band } = p
  const ssh = (cmd: string) => executeSSH(p.targetConnectionId, p.nodeIp, cmd, undefined, { op: 'migration.common' })

  await io.appendLog(jobId, "Opening NFC export lease via vCenter (HttpNfcLease)...", "info")
  await ssh(`mkdir -p ${shellEscape(outputDir)}`)

  const openLease = () => p.snapshotMor
    ? soapExportSnapshot(session, p.snapshotMor)
    : soapExportVm(session, p.sourceVmId)

  // A first lease only counts the disk URLs the VM exposes; every download
  // then opens its own (see the module comment).
  await io.appendLog(jobId, `Initiating NFC export lease via vCenter ${p.snapshotMor ? "ExportSnapshot" : "ExportVm"}...`)
  const probeLease = await openLease()
  let diskCount: number
  let probeDevices: NfcLeaseDeviceUrl[]
  try {
    await io.appendLog(jobId, `NFC lease ${probeLease} created, waiting for ready state...`)
    probeDevices = await soapWaitForNfcLease(session, probeLease)
    diskCount = probeDevices.filter(d => d.disk).length
    if (diskCount === 0) {
      throw new Error("NFC lease returned no disk device URLs (VM has no disks?)")
    }
    await io.appendLog(jobId, `NFC lease ready: ${diskCount} disk URL(s) to download`, "success")
  } catch (err) {
    await soapNfcLeaseAbort(session, probeLease, (err as Error)?.message || "ProxCenter probe error").catch(() => {})
    throw err
  }
  await soapNfcLeaseComplete(session, probeLease).catch(() => {})

  // The download runs on the node, from the address the lease names (an ESXi
  // host, or a proxy port on a hosted vCenter). A node that cannot connect
  // used to wait for curl's connect timeout (134 s) and fail with misleading
  // causes: probe it first, bounded to a few seconds.
  const nodeLabel = p.nodeName || "target"
  const reach = await probeNfcEndpoints(p.targetConnectionId, p.nodeIp, nfcEndpointsOf(probeDevices))
  if ("error" in reach) {
    await io.appendLog(jobId, `Could not probe the NFC download address from the node (${reach.error}); downloading anyway`, "warn")
  } else if (reach.endpoints.some(e => !e.resolved || !e.open)) {
    throw new Error(describeColdUnreachable(nodeLabel, reach.endpoints))
  } else if (reach.endpoints.length) {
    await io.appendLog(jobId, `NFC download address reachable from ${nodeLabel}: ${reach.endpoints.map(e => `${e.host}:${e.port}`).join(", ")}`, "success")
  }

  // The stream probe runs on the node; without it progress falls back to bytes on the wire.
  const probeScript = `${outputDir}/${NFC_PROBE_SCRIPT_NAME}`
  let probeScriptPath: string | null = probeScript
  const scriptWrite = await ssh(`printf '%s' ${shellEscape(NFC_STREAM_PROBE_SCRIPT)} > ${shellEscape(probeScript)}`)
  if (!scriptWrite.success) {
    probeScriptPath = null
    await io.appendLog(jobId, `Could not write the stream probe to ${probeScript}; progress will be estimated from bytes on the wire`, "warn")
  }

  const capacities = Array.from({ length: diskCount }, (_, i) => p.sourceVmwareConfig?.disks[i]?.capacityBytes ?? 0)
  const tracker = new NfcProgressTracker(capacities, band)
  const limit = Math.max(1, Math.min(p.concurrency, diskCount))
  await io.appendLog(jobId, `Downloading ${diskCount} disk(s), up to ${limit} at a time`, "info")
  await io.updateJob(jobId, "transferring", {
    progress: band.offset,
    bytesTransferred: BigInt(0),
    totalBytes: BigInt(tracker.summary().totalBytes),
    transferSpeed: null,
  })

  const decodeScriptPath = needsStreamDecode(capacities) ? `${outputDir}/${NFC_DECODE_SCRIPT_NAME}` : null
  const localPath = (i: number) => `${outputDir}/disk-${i}.${decodeScriptPath ? DECODED_DISK_EXTENSION : "vmdk"}`
  try {
    if (decodeScriptPath) await installStreamDecoder(ssh, decodeScriptPath, nodeLabel, m => io.appendLog(jobId, m, "info"))
    const paths = await runWithConcurrency(diskCount, limit, async (i, abort) => {
      if (io.isCancelled(jobId)) throw new Error("Migration cancelled")
      const tag = `[NFC disk ${i + 1}/${diskCount}]`
      await io.appendLog(jobId, `${tag} Opening fresh NFC lease...`, "info")
      const leaseMor = await openLease()
      let leaseFinalised = false
      try {
        const diskDevices = (await soapWaitForNfcLease(session, leaseMor)).filter(d => d.disk)
        const dev = diskDevices[i]
        if (!dev) {
          throw new Error(`NFC lease returned ${diskDevices.length} disk URL(s) but disk index ${i} is missing`)
        }
        await io.appendLog(
          jobId,
          `${tag} Fresh lease ${leaseMor} ready, ${diskDevices.length} device URL(s) available, targeting index ${i}`,
          "info",
        )
        if (dev.fileSize === 0 && capacities[i] > 0) {
          await io.appendLog(
            jobId,
            `${tag} NFC lease reported fileSize=0 (typical for thin vSAN); using the vCenter capacity of ${gb(capacities[i])} GB until the stream header confirms the size`,
            "info",
          )
        }
        await downloadDiskViaNfc({
          jobId,
          targetConnectionId: p.targetConnectionId,
          nodeIp: p.nodeIp,
          nodeName: nodeLabel,
          session,
          leaseMor,
          device: dev,
          localPath: localPath(i),
          diskIndex: i,
          totalDisks: diskCount,
          capacityHint: capacities[i],
          probeScriptPath,
          decodeScriptPath,
          tracker,
          abort,
          io,
        })
        // Anything unexpected on lease completion is swallowed by the SOAP
        // helper: the disk is on the node, that is what matters.
        await soapNfcLeaseComplete(session, leaseMor)
        leaseFinalised = true
        await p.onDiskReady?.({ index: i, total: diskCount, path: localPath(i) })
        return localPath(i)
      } catch (err) {
        if (!leaseFinalised) {
          await soapNfcLeaseAbort(session, leaseMor, (err as Error)?.message || "ProxCenter migration error").catch(() => {})
        }
        throw err
      }
    })

    const total = tracker.summary().totalBytes
    await io.updateJob(jobId, "transferring", {
      progress: band.offset + band.scale,
      bytesTransferred: BigInt(total),
      transferSpeed: null,
    })
    await io.appendLog(jobId, `All ${diskCount} disk(s) downloaded, NFC leases completed`, "success")
    return paths
  } catch (err) {
    // Completed disks and whatever the aborted downloads left behind.
    const files = Array.from({ length: diskCount }, (_, i) => shellEscape(localPath(i))).join(" ")
    await ssh(`rm -f ${files}`).catch(() => {})
    throw err
  } finally {
    await ssh(`rm -f ${[probeScript, ...(decodeScriptPath ? [decodeScriptPath] : [])].map(shellEscape).join(" ")}`).catch(() => {})
  }
}

/** Put the stream decoder on the node, or fail before anything is downloaded. */
async function installStreamDecoder(
  ssh: (cmd: string) => Promise<{ success: boolean; output?: string; error?: string }>,
  scriptPath: string,
  node: string,
  log: (msg: string) => Promise<void>,
): Promise<void> {
  const check = await ssh(DECODER_CHECK_COMMAND)
  const written = check.output?.trim() === "ok"
    ? await ssh(`printf '%s' ${shellEscape(NFC_STREAM_DECODE_SCRIPT)} > ${shellEscape(scriptPath)}`)
    : { ...check, success: false }
  if (!written.success) {
    throw new Error(
      `The Proxmox node ${node} cannot decode the disk stream of a VM this large: ` +
      `${(written.output || written.error || "no output").trim().slice(0, 300)}`,
    )
  }
  await log(
    "This VM has a disk near or above 2 TiB, more than the compressed VMDK vCenter exports can address: " +
    "its disks are decoded to raw while they download. They take the space of the data they hold, uncompressed, on the temporary storage",
  )
}

interface DiskDownload {
  jobId: string
  targetConnectionId: string
  nodeIp: SshTarget
  nodeName: string
  session: SoapSession
  leaseMor: string
  device: NfcLeaseDeviceUrl
  localPath: string
  diskIndex: number
  totalDisks: number
  /** Capacity from the source VM inspection, 0 when unknown; the stream header overrides it. */
  capacityHint: number
  probeScriptPath: string | null
  /** Set when the stream is decoded to a raw file on the fly instead of being kept as a VMDK. */
  decodeScriptPath: string | null
  tracker: NfcProgressTracker
  abort: { aborted: boolean }
  io: NfcJobIo
}

interface Observation {
  /** Bytes on the node's filesystem. */
  size: number
  /** Bytes of the disk streamed so far, null when the probe is unavailable. */
  position: number | null
  eos: boolean
}

/**
 * Download one disk through its NFC device URL with a detached curl on the
 * node, and feed the shared tracker until curl exits.
 *
 * Auth: NFC URLs accept the SOAP session cookie. It goes into a curl config
 * file (mode 600) rather than the command line so the session id never shows
 * in process listings. Self-signed vCenter certificates need `insecure`.
 */
async function downloadDiskViaNfc(d: DiskDownload): Promise<void> {
  const { jobId, io, tracker, diskIndex, session, device, localPath } = d
  const tag = `[NFC disk ${diskIndex + 1}/${d.totalDisks}]`
  const ssh = (cmd: string) => executeSSH(d.targetConnectionId, d.nodeIp, cmd, undefined, { op: 'migration.common' })

  let capacity = d.capacityHint > 0 ? d.capacityHint : Math.max(0, device.fileSize)
  const diskLabel = () => (capacity > 0 ? `${gb(capacity)} GB` : "unknown size")
  await io.appendLog(jobId, `${tag} Downloading ${device.targetId || device.key} (${diskLabel()})...`)

  // vSphere's Set-Cookie usually returns the session id WITH surrounding double
  // quotes (vmware_soap_session="abc"). Unescaped in a curl config file, the
  // inner quotes stop curl's parser at the first one and drop the session id,
  // which lands as a 401 from vCenter. The lease URL and the output path are
  // quoted the same way: a quote or line break in a value vCenter hands out must
  // not add a directive (an `output` elsewhere is a root file write on the node).
  const cookieEsc = curlConfigQuoted(`Cookie: ${session.cookie || ""}`)

  const ctrlPrefix = `${localPath}.ctrl`
  const pidFile = `${ctrlPrefix}.pid`
  const exitFile = `${ctrlPrefix}.exit`
  const errFile = `${ctrlPrefix}.err`
  const statsFile = `${ctrlPrefix}.stats`
  const curlCfg = `${ctrlPrefix}.curlcfg`
  const statusFile = `${ctrlPrefix}.status`
  const decoderFiles = d.decodeScriptPath ? [statusFile, `${statusFile}.tmp`] : []
  const ctrlFiles = [pidFile, exitFile, errFile, statsFile, ...decoderFiles].map(shellEscape).join(" ")

  // write-out captures the HTTP code, final body size and timing so a
  // silently truncated stream (HTTP 200 with a tiny chunked body) can be
  // diagnosed from the job log.
  const cfgContent = [
    `header = ${cookieEsc}`,
    `output = ${curlConfigQuoted(d.decodeScriptPath ? DECODE_CURL_OUTPUT : localPath)}`,
    `url = ${curlConfigQuoted(device.url)}`,
    String.raw`write-out = "http_code=%{http_code}\nresponse_code=%{response_code}\nsize_download=%{size_download}\ntime_total=%{time_total}\ncontent_type=%{content_type}\nnum_connects=%{num_connects}\nspeed_download=%{speed_download}\n"`,
    "silent",
    "show-error",
    "fail",
    session.insecureTLS ? "insecure" : "",
  ].filter(Boolean).join("\n")

  const writeCfg = await ssh(`printf '%s' ${shellEscape(cfgContent)} > ${shellEscape(curlCfg)} && chmod 600 ${shellEscape(curlCfg)}`)
  if (!writeCfg.success) {
    throw new Error(`Failed to write NFC curl config: ${writeCfg.error}`)
  }

  // The inner command is one argument to bash: inside "..." the node's shell would
  // still expand `$(...)` found in the (request-supplied) temp path.
  const launchCmd = backgroundBashCommand(d.decodeScriptPath
    ? decodeDownloadCommand({ curlCfg, statsFile, errFile, exitFile, script: d.decodeScriptPath, localPath, statusFile })
    : `curl -K ${shellEscape(curlCfg)} >${shellEscape(statsFile)} 2>${shellEscape(errFile)}; ` +
    `echo $? > ${shellEscape(exitFile)}; ` +
    `rm -f ${shellEscape(curlCfg)}`,
  )
  const launch = await ssh(launchCmd)
  // The pid lands in `kill ${pid}` below: anything but digits is a failed launch.
  const pid = parseBackgroundPid(launch.output)
  if (!launch.success || !pid) {
    await ssh(`rm -f ${shellEscape(curlCfg)}`).catch(() => {})
    throw new Error(`Failed to start NFC download: ${launch.error || launch.output}`)
  }
  await ssh(`echo ${pid} > ${shellEscape(pidFile)}`)

  // The pid nohup echoed is the `bash -c` wrapper's. Killing it alone leaves
  // curl streaming as an orphan: the lease stays open on vCenter and the
  // unlinked file keeps growing until the export ends. Kill curl (the
  // wrapper's child) first, then the wrapper.
  const killAndClean = () =>
    ssh(`pkill -TERM -P ${pid} 2>/dev/null; kill ${pid} 2>/dev/null; rm -f ${shellEscape(curlCfg)} ${shellEscape(localPath)} ${ctrlFiles}`).catch(() => {})

  let probeUsable = d.probeScriptPath !== null
  let probe: NfcStreamProbe | null = null
  // The probe only reports a capacity behind a KDMV header: once seen, the
  // stream is known to be a sparse extent, whatever a later read says.
  const headerSeen = () => (probe?.capacity ?? 0) > 0
  /** Null when the node did not answer: nothing is learnt, nothing is disabled. */
  const observe = async (run: typeof ssh = ssh): Promise<Observation | null> => {
    if (d.decodeScriptPath) {
      const res = await run(`cat ${shellEscape(statusFile)} 2>/dev/null || true`)
      const parsed = parseNfcStreamProbe(res.output || "")
      if (parsed) capacity = parsed.capacity
      return parsed ?? (res.success ? { size: 0, position: null, eos: false } : null)
    }
    if (probeUsable) {
      const res = await run(probeCommand(d.probeScriptPath!, localPath, probe?.pos ?? 0, probe?.position ?? 0))
      const parsed = parseNfcStreamProbe(res.output || "")
      if (parsed) {
        probe = parsed
        // The header is the truth for the capacity, whatever the inspection said.
        if (parsed.capacity > 0) capacity = parsed.capacity
        return { size: parsed.size, position: parsed.capacity > 0 ? parsed.position : null, eos: parsed.eos }
      }
      if (!res.success) return null
      probeUsable = false
      await io.appendLog(
        jobId,
        `${tag} Stream probe unavailable on the node (perl missing?); progress falls back to bytes on the wire against the disk capacity`,
        "warn",
      )
    }
    const stat = await run(`stat -c '%s' ${shellEscape(localPath)} 2>/dev/null || echo 0`)
    if (!stat.success) return null
    return { size: Number.parseInt(stat.output?.trim() || "0", 10), position: null, eos: false }
  }
  const sshFinal = (cmd: string) => executeSSH(d.targetConnectionId, d.nodeIp, cmd, FINAL_CHECK_TIMEOUT_MS, { op: 'migration.common' })
  const withRetries = async <T>(attempt: () => Promise<T | null>): Promise<T | null> => {
    for (let i = 0; i < FINAL_CHECK_ATTEMPTS; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, FINAL_CHECK_RETRY_MS))
      const res = await attempt()
      if (res !== null) return res
    }
    return null
  }
  const unreachable = `the node did not answer the checks after the download ` +
    `(${FINAL_CHECK_ATTEMPTS} attempts of up to ${FINAL_CHECK_TIMEOUT_MS / 60000} min)`

  const flush = async () => {
    const s = tracker.summary()
    await io.updateJob(jobId, "transferring", {
      progress: tracker.globalPercent(),
      bytesTransferred: BigInt(Math.round(s.bytesTransferred)),
      totalBytes: BigInt(Math.round(s.totalBytes)),
      transferSpeed: s.transferSpeed,
    })
  }

  const startedAt = Date.now()
  let lastKeepAliveAt = 0
  let lastLoggedPct = -10
  let lastSize = 0
  let stallCounter = 0

  while (true) {
    if (io.isCancelled(jobId)) {
      await killAndClean()
      throw new Error("Migration cancelled")
    }
    if (d.abort.aborted) {
      await killAndClean()
      throw new Error(`${tag} Download aborted after another disk failed`)
    }
    await new Promise(r => setTimeout(r, POLL_MS))

    const exitCheck = await ssh(`cat ${shellEscape(exitFile)} 2>/dev/null || echo RUNNING`)
    const exitOut = exitCheck.output?.trim() || "RUNNING"

    if (exitOut !== "RUNNING") {
      const exitCode = Number.parseInt(exitOut, 10)
      // Read curl's diagnostics before any cleanup: both outcomes may need them.
      const [errCapture, statsCapture] = await Promise.all([
        ssh(`tail -c 1000 ${shellEscape(errFile)} 2>/dev/null`),
        ssh(`cat ${shellEscape(statsFile)} 2>/dev/null`),
      ])
      const curlStderr = (errCapture.output || "").trim()
      const curlStats = (statsCapture.output || "").trim()

      if (exitCode !== 0) {
        await ssh(`rm -f ${shellEscape(localPath)} ${ctrlFiles}`).catch(() => {})
        const decodeFailure = decodeFailureMessage(exitCode, curlStderr)
        if (decodeFailure) throw new Error(`${tag} ${decodeFailure}`)
        const noConnection = nfcNoConnectionMessage(d.nodeName, device.url, exitCode, curlStats, curlStderr)
        if (noConnection) throw new Error(noConnection)
        throw new Error(
          `NFC disk download failed (curl exit ${exitCode}). ` +
          `URL: ${device.url}. ` +
          `Stats: ${curlStats || "(none)"}. ` +
          `Curl stderr: ${curlStderr || "(empty)"}. ` +
          `Common causes: vCenter cert mismatch (set insecureTLS on the connection), ` +
          `expired SOAP session (lease timed out), ` +
          `or vCenter NFC service unhealthy.`,
        )
      }
      if (curlStats) {
        await io.appendLog(jobId, `${tag} curl: ${curlStats.replaceAll("\n", " ")}`, "info")
      }
      const cleanupCtrl = () => ssh(`rm -f ${ctrlFiles}`).catch(() => {})
      const finish = async (wireBytes: number, position: number | null) => {
        await cleanupCtrl()
        tracker.update(diskIndex, {
          positionBytes: capacity > 0 ? capacity : position,
          wireBytes,
          capacityBytes: capacity > 0 ? capacity : undefined,
          done: true,
        })
        await flush()
        const elapsed = (Date.now() - startedAt) / 1000
        await io.appendLog(
          jobId,
          `${tag} Download complete in ${elapsed.toFixed(0)}s: ${wire(wireBytes)} on the wire for a ${diskLabel()} disk`,
          "success",
        )
      }
      if (d.decodeScriptPath) {
        // Exit 0 already says it all: the decoder read the stream to its end
        // marker and wrote every grain. The last status only gives the figures.
        const end = await withRetries(() => observe(sshFinal))
        await finish(end?.size ?? lastSize, null)
        return
      }

      // curl --fail catches HTTP >= 400 but not a truncated chunked body, and
      // vCenter does occasionally end a stream early. Three checks: a minimum
      // size, the KDMV sparse-stream magic, and the end-of-stream marker when
      // the probe could read the stream.
      const final = await withRetries(() => observe(sshFinal))
      const diagSuffix = ` [curl: ${(curlStats || "(no stats)").replaceAll("\n", " ")}]` +
        (curlStderr ? ` [stderr: ${curlStderr.slice(0, 200)}]` : "")
      // Without a final read, the last size polled during the download stands in.
      const got = final?.size ?? lastSize

      if (got < MIN_STREAM_BYTES) {
        await cleanupCtrl()
        throw new Error(
          `NFC disk download produced a suspiciously small file (${got} bytes) at ${localPath}. ` +
          `vCenter likely terminated the NFC lease prematurely; retry the migration.${diagSuffix}`,
        )
      }
      let validStream: boolean
      let magicDump = ""
      if (final && probeUsable) {
        validStream = headerSeen()
      } else if (headerSeen()) {
        validStream = true
      } else {
        const magic = await withRetries(async () => {
          const res = await sshFinal(`head -c 4 ${shellEscape(localPath)} 2>/dev/null | od -An -c | tr -d ' \\n\\t' || echo missing`)
          return res.success ? (res.output || "").trim() : null
        })
        if (magic === null) {
          await cleanupCtrl()
          throw new Error(
            `Could not verify the NFC disk download at ${localPath}: ${unreachable}. ` +
            `Check the node and its storage, then retry the migration.${diagSuffix}`,
          )
        }
        magicDump = magic
        validStream = /K[^K]{0,10}D[^D]{0,10}M[^M]{0,10}V/.test(magicDump)
      }
      if (!validStream) {
        await cleanupCtrl()
        throw new Error(
          `NFC disk download did not produce a valid VMDK sparse stream at ${localPath} ` +
          `(expected KDMV magic${magicDump ? `, got: "${magicDump.slice(0, 40)}"` : ""}). ` +
          `vCenter likely returned an error body instead of the disk stream.${diagSuffix}`,
        )
      }
      if (!final) {
        await io.appendLog(
          jobId,
          `${tag} The stream header was valid but ${unreachable}; keeping the ${wire(got)} downloaded, ` +
          `virt-v2v will reject the stream during conversion if it is truncated`,
          "warn",
        )
      } else if (probeUsable && !final.eos) {
        await io.appendLog(
          jobId,
          `${tag} Stream ended without its end-of-stream marker: the download may be truncated, ` +
          `virt-v2v will reject a malformed stream during conversion`,
          "warn",
        )
      } else if (!probeUsable && capacity > GB && got / capacity < 0.005) {
        // Without the probe the only hint left is the size ratio: a few tens
        // of KB for a large disk is either an empty data disk or a silent
        // truncation. virt-v2v tells them apart during conversion.
        await io.appendLog(
          jobId,
          `${tag} Only ${wire(got)} on the wire for a ${gb(capacity)} GB disk: either an empty data disk or a silent NFC truncation, ` +
          `virt-v2v will reject the stream if it is malformed`,
          "warn",
        )
      }

      await finish(got, final?.position ?? null)
      return
    }

    const obs = await observe()
    // A poll the node did not answer teaches nothing: no stall counted, no
    // progress moved back, but the lease below still gets its keep-alive.
    if (obs) {
      if (obs.size === lastSize) {
        stallCounter++
        const maxPolls = obs.eos ? MAX_FLUSH_POLLS : MAX_STALL_POLLS
        if (stallCounter >= maxPolls) {
          await killAndClean()
          throw new Error(
            `NFC disk download stalled: no progress for ${(maxPolls * POLL_MS / 60000).toFixed(0)} min ` +
            `at ${gb(obs.size)} GB on the wire (disk ${diskLabel()})`,
          )
        }
      } else {
        stallCounter = 0
        lastSize = obs.size
      }

      tracker.update(diskIndex, {
        positionBytes: obs.position,
        wireBytes: obs.size,
        capacityBytes: capacity > 0 ? capacity : undefined,
      })
      const pct = tracker.diskPercent(diskIndex) ?? 0
      if (pct >= lastLoggedPct + 10) {
        const wireRate = tracker.summary().wireMBps
        const rate = wireRate == null ? "" : `, ${wireRate.toFixed(1)} MB/s on the wire`
        let where: string
        if (obs.position != null && capacity > 0) {
          where = `${gb(obs.position)} GB of ${gb(capacity)} GB, ${wire(obs.size)} on the wire${rate}`
        } else if (capacity > 0) {
          where = `${wire(obs.size)} on the wire for a ~${gb(capacity)} GB disk${rate}`
        } else {
          where = `${wire(obs.size)} on the wire${rate}`
        }
        await io.appendLog(jobId, `${tag} ${pct}% (${where})`)
        lastLoggedPct = pct
      }
      await flush()
    }

    // Keep the lease alive; a failure here is not fatal, curl will surface a dead lease itself.
    if (Date.now() - lastKeepAliveAt >= KEEPALIVE_MS) {
      await soapNfcLeaseProgress(session, d.leaseMor, tracker.diskPercent(diskIndex) ?? 0).catch(() => {})
      lastKeepAliveAt = Date.now()
    }
  }
}

/**
 * curl could not open a connection at all (exit 7 "couldn't connect" or 28
 * "timeout", with num_connects=0): the node has no route to the download
 * address, which none of the usual causes (certificate, session, NFC service)
 * explains. Null for any other failure.
 */
export function nfcNoConnectionMessage(node: string, url: string, exitCode: number, curlStats: string, curlStderr: string): string | null {
  if (exitCode !== 7 && exitCode !== 28) return null
  if (!/^num_connects=0$/m.test(curlStats)) return null
  let where = url
  try {
    const u = new URL(url)
    where = `${u.hostname}:${u.port || (u.protocol === "http:" ? "80" : "443")}`
  } catch { /* keep the raw URL */ }
  return `The Proxmox node ${node} could not connect to ${where} (curl exit ${exitCode}, no connection made). ` +
    `The NFC download runs on the Proxmox node, not on ProxCenter: allow the node's IP on the vCenter side ` +
    `(for a hosted vCenter, its allowed IPs) and in every firewall in between. ` +
    `URL: ${url}. Curl stderr: ${curlStderr || "(empty)"}.`
}
