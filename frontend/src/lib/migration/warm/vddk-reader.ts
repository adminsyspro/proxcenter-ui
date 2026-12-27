import { watchCancel } from "./cancel-watch"
import { executeSSH, shellEscape } from "@/lib/ssh/exec"
import { NBD_RELEASE_HOLDERS_FN, nbdReleaseHoldersCall } from "../nbd-holders"
import { buildNbdkitVddkCmd, type VddkOpts } from "./vddk-cmd"
import { NodeRestartedError } from "./node-boot"
import { rateFileOf } from "./rate-file"
import { type SshTarget } from "@/lib/ssh/node-endpoint-core"

/** The only shape a kernel NBD device parsed from remote output may take before it reaches a command. */
export const NBD_DEVICE_RE = /^\/dev\/nbd\d{1,4}$/

/** A running nbdkit-vddk reader: the kernel device it is attached to plus the
 *  node-side resources (socket, password file, log) that must be cleaned up. */
export interface VddkReaderHandle {
  nbdDev: string
  sock: string
  pwFile: string
  logFile?: string
}

/**
 * Attach a running nbdkit unix socket to the first FREE kernel NBD device and
 * echo the device it chose as `NBD_DEV=/dev/nbdN` (or `NBD_ALLOC_FAILED: …` and
 * a non-zero exit when none could be attached).
 *
 * `modprobe nbd` is a no-op when the module is already loaded; `max_part=0`
 * keeps the kernel from scanning the source disk's partition table (we read it
 * as a flat image).
 *
 * We iterate /dev/nbd0../dev/nbd15 and skip any device whose kernel client is
 * live (`/sys/block/nbdN/pid` non-empty), then attach to the first free one.
 * This deliberately replaces the old fixed per-disk device (#521): a /dev/nbdN
 * left allocated by a previous failed/aborted attempt (or by an unrelated NBD
 * user) keeps its pid file, so it is skipped instead of blocking every retry
 * with "nbd0 already in use". This also sidesteps a *wedged* device whose pid
 * file points at a now-dead process (`nbd-client -d` cannot reclaim it and
 * `rmmod nbd` refuses while it is held) — it stays non-empty, so we skip it and
 * use the next free device instead of failing (#521 field case).
 * We NEVER `nbd-client -d` a device we did not attach: if a candidate we saw
 * free was grabbed by a concurrent migration between the pid check and our
 * attach, our `nbd-client -unix` simply fails (the device is in use) and we move
 * on to the next candidate — detaching it here would disconnect the other job's
 * live reader and corrupt its copy. So no node-wide lock is needed.
 * A failure on a device that is still clean afterwards (no pid, size 0) is the
 * server's: nbdkit could not open the disk. The loop stops there instead of
 * offering the same socket to the fifteen other devices, which behind the retry
 * filter cost a minute each (roadmap#177), and says so with NBD_SERVER_REFUSED
 * rather than NBD_ALLOC_FAILED: no device was missing, the source refused.
 * `sock` is a system-generated path, escaped all the same so the builder does
 * not depend on its callers for safety.
 */
export function buildNbdConnectCmd(sock: string): string {
  return [
    "modprobe nbd max_part=0 2>/dev/null",
    "ATTACHED=",
    "REFUSED=",
    "for i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do",
    "  [ -s /sys/block/nbd$i/pid ] && continue",
    `  if err=$(nbd-client -unix ${shellEscape(sock)} /dev/nbd$i 2>&1); then ATTACHED=/dev/nbd$i; echo "NBD_DEV=$ATTACHED"; break; fi`,
    // Next device only when this one was taken meanwhile (pid or size set). A
    // clean device that still failed means nbdkit refused the open: every other
    // device would get the same answer, one retry window each.
    `  [ -s /sys/block/nbd$i/pid ] || [ "$(cat /sys/block/nbd$i/size 2>/dev/null)" != 0 ] || { REFUSED=1; break; }`,
    "done",
    `[ -n "$ATTACHED" ] || { if [ -n "$REFUSED" ]; then echo "${NBD_SERVER_REFUSED} \${err}"; else echo "NBD_ALLOC_FAILED: \${err}"; fi; exit 1; }`,
  ].join("\n")
}

/** What the attach command prints when nbdkit refused to open the source disk. */
export const NBD_SERVER_REFUSED = "NBD_SERVER_REFUSED:"

/**
 * The message a failed attach is reported with. When nbdkit refused the open,
 * the cause is its log (the VDDK library's or the NBD server's answer), not the
 * kernel NBD devices: the message says so and gives each distinct error line of
 * the log once, since the retry filter repeats the same open, and with it the
 * same lines, several times. nbd-client's own negotiation chatter adds nothing
 * there and is left out.
 */
export function nbdAttachError(connectOutput: string, nbdkitLog: string): string {
  const log = nbdkitLog.trim()
  if (connectOutput.includes(NBD_SERVER_REFUSED)) {
    const errors = nbdkitLogErrors(log)
    return `nbdkit could not open the source disk: ${errors.length ? errors.join("\n") : log || "(empty)"}`
  }
  return `nbd-client failed to attach a free NBD device: ${connectOutput.trim()} | nbdkit log: ${log || "(empty)"}`
}

/**
 * Release holders first so host-activated guest LVM volumes cannot keep the
 * NBD device pinned after detach (#535).
 * Detach the device, kill the nbdkit serving this socket (matched by its argv,
 * not a PID, so it works even after nbdkit daemonizes), and remove the socket,
 * password file, and log. Each step is best-effort so teardown never aborts on
 * an already-gone resource.
 */
export function buildReaderTeardownCmd(h: VddkReaderHandle): string {
  const files = [h.sock, h.sock && rateFileOf(h.sock), h.pwFile, h.logFile].filter((f): f is string => !!f).map(shellEscape).join(" ")
  // Only detach a device we actually own. When attach failed before any device
  // was chosen (h.nbdDev === ""), a bare `nbd-client -d` would error and could
  // target an unintended device — so skip it entirely in that case. The device
  // name was parsed from remote output, so only a real /dev/nbdN is detached.
  const detach = NBD_DEVICE_RE.test(h.nbdDev)
    ? `${NBD_RELEASE_HOLDERS_FN}\n${nbdReleaseHoldersCall(h.nbdDev)}; nbd-client -d ${h.nbdDev} 2>/dev/null; `
    : ""
  // The pkill pattern is "[n]bdkit" (a one-character class), not "nbdkit":
  // pkill -f matches against each process's FULL command line, and this teardown
  // command's own shell carries the pattern string in its argv (and the sock path
  // again in the rm), so a literal "nbdkit.*<sock>" would also match — and SIGTERM —
  // the teardown shell itself (exit 143, and the rm cleanup never runs, leaking the
  // temp files). "[n]bdkit" still matches the real `nbdkit …` process but no longer
  // matches this shell's own "[n]bdkit" literal.
  return `${detach}pkill -f ${shellEscape(`[n]bdkit.*${h.sock}`)} 2>/dev/null; rm -f ${files}`
}

export interface PollOpts {
  intervalMs?: number; maxAttempts?: number
  /** Ends the start at once: with the source unreachable the attach alone lasts minutes. */
  cancelled?: () => boolean
}

/**
 * Budget for the launch command alone. It only backgrounds nbdkit, so it takes
 * a second or two on a healthy node, but a node busy applying deltas answered
 * it in 37 s once, past the 30 s executeSSH default: the job gave up while the
 * command went on to start nbdkit anyway (#1028).
 */
export const VDDK_LAUNCH_TIMEOUT_MS = 120_000

/**
 * Budget for the attach. nbd-client returns only once nbdkit has opened the
 * disk during the NBD handshake, and the retry filter (vddk-cmd.ts) reopens a
 * failed open with delays of 2 to 32 s, about a minute in all. Under the 30 s
 * executeSSH default the attach was cut off in the middle of those retries,
 * with an empty nbdkit log instead of the VDDK error (roadmap#177, lab, an open
 * right after a source consolidation). Past this budget the error is real and
 * the log holds it.
 */
export const VDDK_ATTACH_TIMEOUT_MS = 180_000

/** Attach a reader's socket; a cancellation stops its nbdkit, which makes nbd-client return. */
export async function attachUnlessCancelled(connectionId: string, nodeIp: SshTarget, sock: string, cancelled: (() => boolean) | undefined, stop: () => Promise<unknown>) {
  const watch = cancelled && watchCancel({ cancelled, stop })
  try {
    return await executeSSH(connectionId, nodeIp, buildNbdConnectCmd(sock), VDDK_ATTACH_TIMEOUT_MS, { op: 'migration.warm' })
  } finally {
    watch?.done()
  }
}

/**
 * Stop every nbdkit reader of one job and remove its socket, password and log
 * files, whatever disk they belong to. Backstop for a reader whose launch the
 * job gave up on: the node may have started it after the teardown of that
 * failed launch already ran, so no handle knows about it. Same `[n]bdkit`
 * trick as buildReaderTeardownCmd so the shell does not match itself.
 */
export function buildJobReaderSweepCmd(jobId: string): string | null {
  // The id lands unquoted in a glob and a pkill pattern: accept only what a
  // cuid can contain, and sweep nothing rather than something else.
  if (!/^[A-Za-z0-9_-]+$/.test(jobId)) return null
  const prefix = `/tmp/proxcenter-vddk-${jobId}-`
  return `pkill -f "[n]bdkit.*${prefix}" 2>/dev/null; rm -f ${prefix}*`
}

/**
 * Start an nbdkit-vddk reader on the PVE node and attach it to a free NBD device:
 *   1. write the ESXi password to opts.passwordFile (0600, no trailing newline)
 *      and launch `buildNbdkitVddkCmd(opts)` backgrounded with output to a log,
 *   2. poll until the unix socket appears (VDDK login can take a few seconds),
 *   3. attach the socket to the first free kernel NBD device and record which
 *      one was chosen in the returned handle.
 * On socket timeout the nbdkit log is read back so the caller sees the real
 * VDDK failure (bad thumbprint, snapshot gone, …) rather than a bare timeout.
 */
export async function startVddkReader(
  connectionId: string,
  nodeIp: SshTarget,
  opts: VddkOpts,
  esxiPassword: string,
  poll: PollOpts = {},
): Promise<VddkReaderHandle> {
  const intervalMs = poll.intervalMs ?? 1000
  const maxAttempts = poll.maxAttempts ?? 60
  const logFile = `${opts.sock}.log`

  // Write the password file, clear any stale socket, then background nbdkit.
  // umask 077 in a subshell makes the password file 0600; printf '%s' writes no
  // trailing newline, which nbdkit's `password=+FILE` would otherwise treat as
  // part of the password.
  const launch =
    `(umask 077; printf '%s' ${shellEscape(esxiPassword)} > ${shellEscape(opts.passwordFile)}); ` +
    `fuser -k ${shellEscape(opts.sock)} 2>/dev/null; rm -f ${shellEscape(opts.sock)} ${shellEscape(rateFileOf(opts.sock))}; ` +
    `nohup ${buildNbdkitVddkCmd(opts)} > ${shellEscape(logFile)} 2>&1 & echo $!`
  const launchRes = await executeSSH(connectionId, nodeIp, launch, VDDK_LAUNCH_TIMEOUT_MS, { op: 'migration.warm' })
  if (!launchRes.success) {
    // The command may have written the password file and started nbdkit before
    // it failed or ran out of time: remove them like the two later failure
    // paths do (nbdDev:"" for the same reason).
    await stopVddkReader(connectionId, nodeIp, { nbdDev: "", sock: opts.sock, pwFile: opts.passwordFile, logFile }).catch(() => {})
    throw new Error(`failed to launch nbdkit-vddk: ${launchRes.error || launchRes.output}`)
  }

  // Poll for the listening socket.
  let ready = false
  for (let i = 0; i < maxAttempts && !poll.cancelled?.(); i++) {
    const check = await executeSSH(connectionId, nodeIp, `test -S ${shellEscape(opts.sock)} && echo EXISTS`, undefined, { op: 'migration.warm' })
    if (check.output?.includes("EXISTS")) { ready = true; break }
    if (intervalMs > 0) await new Promise(r => setTimeout(r, intervalMs))
  }
  if (!ready) {
    if (poll.cancelled?.()) {
      await stopVddkReader(connectionId, nodeIp, { nbdDev: "", sock: opts.sock, pwFile: opts.passwordFile, logFile }).catch(() => {})
      throw new Error("Migration cancelled")
    }
    const log = await executeSSH(connectionId, nodeIp, `cat ${shellEscape(logFile)} 2>/dev/null | tail -n 20`, undefined, { op: 'migration.warm' })
    // No device was attached (we never reached the attach step), so pass nbdDev:""
    // — teardown must not `nbd-client -d` a device this reader never owned.
    await stopVddkReader(connectionId, nodeIp, { nbdDev: "", sock: opts.sock, pwFile: opts.passwordFile, logFile }).catch(() => {})
    throw new Error(`nbdkit-vddk socket never appeared. nbdkit log: ${log.output?.trim() || "(empty)"}`)
  }

  // Attach the socket to the first free kernel NBD device; the command echoes
  // the device it chose as "NBD_DEV=/dev/nbdN".
  const connect = await attachUnlessCancelled(connectionId, nodeIp, opts.sock, poll.cancelled,
    () => stopVddkReader(connectionId, nodeIp, { nbdDev: "", sock: opts.sock, pwFile: opts.passwordFile, logFile }))
  const reported = (connect.output ?? "")
    .split("\n").map(l => l.trim())
    .find(l => l.startsWith("NBD_DEV="))?.slice("NBD_DEV=".length).trim() ?? ""
  // Remote output: only a real /dev/nbdN may reach the dd and teardown commands.
  const nbdDev = NBD_DEVICE_RE.test(reported) ? reported : ""
  if (poll.cancelled?.()) {
    await stopVddkReader(connectionId, nodeIp, { nbdDev, sock: opts.sock, pwFile: opts.passwordFile, logFile }).catch(() => {})
    throw new Error("Migration cancelled")
  }
  if (!connect.success || !nbdDev) {
    // The VDDK failure detail lands in the nbdkit log (and the nbd-client output
    // via the command's NBD_ALLOC_FAILED echo), not in the orchestrator's generic
    // exit message — read both before teardown removes the log.
    const log = await executeSSH(connectionId, nodeIp, `cat ${shellEscape(logFile)} 2>/dev/null | tail -n 40`, undefined, { op: 'migration.warm' })
    await stopVddkReader(connectionId, nodeIp, { nbdDev, sock: opts.sock, pwFile: opts.passwordFile, logFile }).catch(() => {})
    throw new Error(nbdAttachError(connect.output || connect.error || "", log.output ?? ""))
  }

  return { nbdDev, sock: opts.sock, pwFile: opts.passwordFile, logFile }
}

/** The distinct `error:` lines of an nbdkit log, in order (the retry filter repeats each one). */
export function nbdkitLogErrors(nbdkitLog: string): string[] {
  return [...new Set(nbdkitLog.split("\n").map(l => l.trim()).filter(l => /\berror:/.test(l)))]
}

/**
 * The error of a copy that failed while its reader was up, with what nbdkit
 * logged about it. The copy's own message is dd's ("Input/output error" on the
 * nbd device); the reason, the VDDK library's answer, is in the reader's log,
 * which the teardown removes. Call it before stopVddkReader. Returns the error
 * unchanged for a cancellation, a reader without a log, or a log without errors.
 */
export async function withReaderLog(connectionId: string, nodeIp: SshTarget, handle: VddkReaderHandle, error: unknown): Promise<unknown> {
  if (!(error instanceof Error) || !handle.logFile || error.message === "Migration cancelled" || error instanceof NodeRestartedError) return error
  let log = ""
  try {
    log = (await executeSSH(connectionId, nodeIp, `tail -n 40 ${shellEscape(handle.logFile)} 2>/dev/null`, undefined, { op: 'migration.warm' })).output ?? ""
  } catch {
    // The log could not be read: the copy's own error stands.
  }
  const errors = nbdkitLogErrors(log)
  if (errors.length === 0) return error
  return new Error(`${error.message} | nbdkit log: ${errors.join(" | ")}`, { cause: error })
}

/** Tear down a reader started by startVddkReader. Best-effort; safe to call twice. */
export async function stopVddkReader(connectionId: string, nodeIp: SshTarget, handle: VddkReaderHandle): Promise<void> {
  await executeSSH(connectionId, nodeIp, buildReaderTeardownCmd(handle), undefined, { op: 'migration.warm' })
}
