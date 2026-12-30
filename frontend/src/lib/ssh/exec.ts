import { Client } from "ssh2"
import { Agent } from "undici"
import { prisma } from "@/lib/db/prisma"
import { decryptSecret } from "@/lib/crypto/secret"
import { isConnectionLicenseExcluded, licenseExcludedError, PveLicenseExcludedError } from "@/lib/license/exclusions"
import { safeLog } from "@/lib/log/sanitize"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { hostKeyAlgorithms, makeHostVerifier, type HostKeyRefusal } from "@/lib/ssh/host-key-store"
import { resolveSshTargetPort, sshTargetHost, type SshTarget } from "@/lib/ssh/node-endpoint-core"
import { exitFailureText } from "@/lib/ssh/exit-status"
import { hasSudoMark, resolveSudo } from "@/lib/ssh/sudo"
import { hasOrchestrator, ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { isRefusal, judgeNodeCommand, recordRefusal, refusalResult, type Verdict } from "@/lib/ssh/barrier"
import { isExactOp, type SshOp } from "@/lib/ssh/catalog/ops"

export type { SshOp } from "@/lib/ssh/catalog/ops"

// Dispatcher for /ssh/exec with undici's own headers/body timeouts turned off.
// Their default is 300s, so any remote command running longer than five minutes
// (a warm-migration dd segment, a thick zeroing) failed as a bare
// "TypeError: fetch failed" while the orchestrator was still running it; that
// read as "unreachable", and the same command was started a second time over
// ssh2 on top of the first (two dd on one range, discussion #1076). The call is
// bounded by the caller's AbortSignal.timeout instead.
const orchestratorExecDispatcher = new Agent({ allowH2: false, headersTimeout: 0, bodyTimeout: 0 })

// Error codes meaning the request never reached the orchestrator, so the command
// cannot have started there and running it over ssh2 is safe. Anything else
// (socket closed mid-response, undici timeouts) means it may be running.
const ORCHESTRATOR_NOT_REACHED_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
])

/**
 * Escape a string for safe use as a shell argument.
 * Wraps in single quotes and escapes embedded single quotes.
 */
export function shellEscape(arg: string): string {
  return "'" + arg.replaceAll("'", String.raw`'\''`) + "'"
}

export interface SSHResult {
  success: boolean
  output?: string
  error?: string
  /** Set when the host key was refused: the key it presented, now pending. */
  hostKey?: HostKeyRefusal
  /** SSH_COMMAND_REFUSED when the SSH command catalog refused the command (lib/ssh/barrier). */
  code?: string
}

// Keepalive on every ssh2 connection: send a probe every 15s and give up after
// 4 unanswered probes (~60s). A plain `dd` copy emits nothing for hours, so its
// SSH control channel sits idle and a NAT/firewall (e.g. an inter-site IPsec link)
// silently drops the session; with no keepalive ssh2 neither keeps it warm nor
// notices the drop, so the call hangs to the absolute cap (12h) before failing.
// Keepalives keep the session warm AND surface a dead link as a fast
// `conn.on('error')` instead of a multi-hour hang (adminsyspro/proxcenter-ui#445).
const SSH_KEEPALIVE_INTERVAL_MS = 15_000
const SSH_KEEPALIVE_COUNT_MAX = 4

/** Optional per-call streaming/inactivity controls for executeSSH(Direct). */
export interface SSHExecOpts {
  /** The operation the command belongs to (lib/ssh/catalog/ops): the barrier
   *  checks the command against that operation's shapes only (roadmap#107). */
  op: SshOp
  /** Fail the command if no stdout/stderr byte arrives for this long. Pair with a
   *  command that emits progress (e.g. `dd status=progress`) so a genuinely stalled
   *  transfer fails fast while a moving one is never cut off. Off when unset. */
  inactivityMs?: number
  /** Called with each stdout/stderr chunk as it streams (e.g. to log live dd
   *  progress). Only honoured on the ssh2 path. */
  onData?: (chunk: string) => void
  /** The command only reads (a probe, a sysfs or log read, a screendump), so
   *  it may run on a connection outside the license, where every other
   *  command is refused (roadmap#58). A caller vouches for its own command;
   *  in doubt, leave it unset and the command is refused there. The claim
   *  stands for a catalog command only when its shape is marked readOnly in
   *  the catalog, the very flag the orchestrator judges by (readOnlyClaim). */
  readOnly?: boolean
  /** The command runs as the SSH account: only the programs it marks with
   *  asRoot() (lib/ssh/sudo) escalate, as `sudo -n <program>`. Implied by a
   *  command carrying a mark, and by any catalog operation that is not a
   *  migration. Without it, an unmarked command keeps the
   *  historical `sudo sh -c '<command>'` wrapping, which only a full sudoers
   *  grant satisfies (migrations). */
  asAccount?: boolean
  /** Sent on the command's stdin, then closed. The way to hand a secret to a
   *  node: a command line lands in the sudo log and in ps, stdin does not.
   *  Only honoured on the ssh2 path, so the call skips the orchestrator. */
  stdin?: string
}

/**
 * Build the ssh2 connect config, with keepalive always on (see the constants
 * above) and host-key verification against the confirmed keys. Auth is key (+ optional passphrase) or
 * password (+ keyboard-interactive), matching what the connection record holds.
 */
export function buildConnectConfig(opts: {
  host: string; port: number; user: string; key?: string; password?: string; passphrase?: string
  /** Called when the host key is refused (not confirmed, or changed), so the
   *  caller can replace ssh2's opaque handshake error. */
  onRefusal?: (refusal: HostKeyRefusal, message: string) => void
  /** Host key algorithms to offer (hostKeyAlgorithms()), so the server
   *  presents a key type ProxCenter holds a trusted key for. */
  hostKeyAlgorithms?: string[]
}): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    host: opts.host,
    port: opts.port,
    username: opts.user,
    readyTimeout: 30_000,
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
    // Only a confirmed host key is accepted; an unknown or changed one
    // refuses the connection (ssh2 trusts every key by default).
    hostVerifier: makeHostVerifier(opts.host, opts.port, opts.onRefusal),
  }
  if (opts.hostKeyAlgorithms?.length) cfg.algorithms = { serverHostKey: opts.hostKeyAlgorithms }
  if (opts.key) {
    cfg.privateKey = opts.key
    if (opts.passphrase) cfg.passphrase = opts.passphrase
  }
  if (opts.password) {
    cfg.password = opts.password
    cfg.tryKeyboard = true
  }
  return cfg
}

/**
 * True when a thrown value is an AbortSignal.timeout() abort. `AbortSignal.timeout`
 * rejects the fetch with a DOMException named "TimeoutError" (some runtimes:
 * "AbortError"). On such a timeout the orchestrator may have already started, or
 * finished, the command, so the caller must NOT silently re-run it over ssh2 —
 * that risks a second multi-hour operation (#445). Genuine connection failures
 * (TypeError "fetch failed", ECONNREFUSED) return false → fall back to ssh2.
 */
export function isOrchestratorTimeoutError(err: unknown): boolean {
  const name = (err as { name?: string } | null | undefined)?.name
  return name === "TimeoutError" || name === "AbortError"
}

/**
 * True when a failed orchestrator fetch provably never reached the orchestrator
 * (refused, unresolvable, unroutable, connect timeout). Only then is falling back
 * to ssh2 safe: once the request is out, a lost response says nothing about the
 * command, which may still be running there (#1076).
 */
export function isOrchestratorNotReachedError(err: unknown): boolean {
  let e: unknown = err
  for (let depth = 0; e && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code
    if (typeof code === "string" && ORCHESTRATOR_NOT_REACHED_CODES.has(code)) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

/**
 * A resettable inactivity timer. Armed on creation; `bump()` restarts the
 * countdown (call it on every byte of activity), `clear()` cancels it, and
 * `onFire` runs once if the full interval elapses without a bump.
 */
export function createInactivityTimer(ms: number, onFire: () => void): { bump: () => void; clear: () => void } {
  let handle: ReturnType<typeof setTimeout> | null = null
  const bump = () => {
    if (handle) clearTimeout(handle)
    handle = setTimeout(onFire, clampTimerMs(ms))
  }
  const clear = () => {
    if (handle) { clearTimeout(handle); handle = null }
  }
  bump()
  return { bump, clear }
}

// sudo's own refusals when a full grant is missing: no password can be typed
// in a non-interactive session, or the command is outside the sudoers rules.
const SUDO_REFUSED = /sudo: (a password is required|a terminal is required|sorry, user \S+ is not allowed)/

/**
 * A command still wrapped in `sudo sh -c` (the migration pipelines) needs the
 * full grant of the migrations profile: say so instead of sudo's bare refusal.
 */
export function explainSudoRefusal(result: SSHResult, wrapped: boolean): SSHResult {
  if (!wrapped || result.success) return result
  const text = `${result.error ?? ""}\n${result.output ?? ""}`

  if (!SUDO_REFUSED.test(text)) return result

  return {
    ...result,
    error: "sudo refused the command: this operation runs a whole script as root and needs the migrations sudo profile (NOPASSWD: ALL), see Settings > SSH commands",
  }
}

/** Longest delay a Node timer takes: a 32-bit signed count of milliseconds, 24.8 days. */
export const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * A timeout a Node timer can hold. Past MAX_TIMER_MS setTimeout does not wait
 * longer, it fires after 1 ms (TimeoutOverflowWarning): the copy budget of a
 * disk with more than 2 TiB to copy, which grows with its bytes, cut the dd off
 * as it started and failed the migration on that disk (v1.5.0 field case).
 */
export function clampTimerMs(ms: number): number {
  return Math.min(ms, MAX_TIMER_MS)
}

/**
 * Execute an SSH command with orchestrator-first, ssh2-fallback strategy.
 *
 * 1. Try the Go orchestrator POST /api/v1/ssh/exec
 * 2. When the orchestrator was never reached (refused, unresolvable) or rejects
 *    the command → direct ssh2 execution
 *
 * A call that streams (`onData`) or guards inactivity goes straight to ssh2: the
 * orchestrator answers once at the end, so neither option can work through it.
 *
 * `target` is a bare host (the connection port applies, unless a node override
 * matches that host) or an endpoint from resolveNodeSshEndpoint carrying the
 * node's own port.
 */
export async function executeSSH(
  connectionId: string,
  target: SshTarget,
  command: string,
  requestedTimeoutMs: number | undefined,
  execOpts: SSHExecOpts,
): Promise<SSHResult> {
  const timeoutMs = clampTimerMs(requestedTimeoutMs ?? 30_000)
  // A connection outside the license is read-only for ProxCenter
  // (roadmap#58): only a command its caller vouches for as read-only, and
  // that the catalog reads the same way, may run there. Decided first,
  // before any credential is read or any call is made.
  const readOnly = readOnlyClaim(execOpts, command)
  if (!readOnly && await isConnectionLicenseExcluded(connectionId)) {
    throw await licenseExcludedError(connectionId)
  }

  // Load via the global (unscoped) prisma. SSH credentials live on the
  // connection record owned by the provider tenant; a tenant in vDC mode
  // legitimately needs to reach those credentials to run commands on
  // their own VMs (e.g. qm unlock). Authorisation is the caller's job —
  // the route that hits executeSSH must already have verified the
  // tenant's claim on this connection (RBAC permission + vDC scope).
  // Using the tenant-scoped prisma here would silently return null for
  // any cross-tenant lookup and the "SSH not enabled" error would lie
  // about the actual root cause.
  const connection = await prisma.connection.findUnique({
    where: { id: connectionId },
    select: {
      sshEnabled: true,
      sshPort: true,
      sshUser: true,
      sshAuthMethod: true,
      sshKeyEnc: true,
      sshPassEnc: true,
      sshUseSudo: true,
    },
  })

  if (!connection?.sshEnabled) {
    return { success: false, error: "SSH not enabled for this connection" }
  }

  const nodeIp = sshTargetHost(target)
  const port = await resolveSshTargetPort(prisma, connectionId, target, connection.sshPort)
  const user = connection.sshUser || "root"

  // Decrypt credentials based on configured auth method
  let key: string | undefined
  let password: string | undefined
  let passphrase: string | undefined

  const authMethod = connection.sshAuthMethod || (connection.sshKeyEnc ? "key" : "password")

  if (authMethod === "key" && connection.sshKeyEnc) {
    try {
      key = decryptSecret(connection.sshKeyEnc)
    } catch {
      return { success: false, error: "Failed to decrypt SSH key" }
    }
    // Passphrase for key
    if (connection.sshPassEnc) {
      try {
        passphrase = decryptSecret(connection.sshPassEnc)
      } catch {
        // Ignore passphrase decryption errors
      }
    }
  } else if (authMethod === "password" && connection.sshPassEnc) {
    try {
      password = decryptSecret(connection.sshPassEnc)
    } catch {
      return { success: false, error: "Failed to decrypt SSH password" }
    }
  } else {
    // Fallback: try whatever is available
    if (connection.sshKeyEnc) {
      try { key = decryptSecret(connection.sshKeyEnc) } catch {}
    }
    if (connection.sshPassEnc) {
      try {
        const decrypted = decryptSecret(connection.sshPassEnc)
        if (key) passphrase = decrypted
        else password = decrypted
      } catch {}
    }
  }

  // Prefix command with sudo if configured AND the SSH user is not root.
  // The connection-form help text promises this conditional behavior
  // ("Prefix commands with sudo when the SSH user is not root"). Honoring it
  // here matters on Debian 13 / PVE 9, where `sudo` is not installed by
  // default — wrapping a root-user command with `sudo sh -c '...'` would
  // otherwise fail every check with `bash: sudo: command not found`.
  // Use `sudo sh -c '...'` so compound commands (&&, ||, pipes, redirects)
  // all execute under sudo. Naive `sudo cmd1 && cmd2` only sudo's cmd1.
  return executeSSHWithCredentials(
    connectionId,
    { host: nodeIp, port, user, key, password, passphrase, useSudo: !!connection.sshUseSudo },
    command, timeoutMs, { ...execOpts, readOnly },
  )
}

/**
 * Whether a caller's readOnly claim stands. A command of an exact operation
 * is read-only only when the shape it matches is marked readOnly in the
 * catalog: the orchestrator judges by that flag, so a claim it would refuse
 * is refused here first, with the license message rather than a catalog
 * disagreement. A transitional migration command keeps its caller's word,
 * the orchestrator's allowlist not knowing it yet.
 */
export function readOnlyClaim(execOpts: SSHExecOpts, command: string): boolean {
  if (execOpts.readOnly !== true) return false
  const verdict = judgeNodeCommand(execOpts.op, command)
  if (isRefusal(verdict)) return false

  return verdict.kind === 'transitional' || verdict.readOnly
}

/** The decrypted SSH access of a connection, for one node. */
export interface NodeSshAccess {
  host: string
  port: number
  user: string
  key?: string
  password?: string
  passphrase?: string
  /** The connection's "prefix commands with sudo" setting. */
  useSudo: boolean
}

/**
 * executeSSH once the credentials are read: the barrier, then the
 * orchestrator, then ssh2. Exported for the callers that read the
 * credentials themselves (the cross-cluster watcher, outside any request).
 */
export async function executeSSHWithCredentials(
  connectionId: string,
  access: NodeSshAccess,
  command: string,
  timeoutMs: number,
  execOpts: SSHExecOpts,
): Promise<SSHResult> {
  const { host: nodeIp, port, user, key, password, passphrase } = access
  const needsSudo = access.useSudo && user !== 'root'
  const line = command
  // A catalog operation marks with asRoot() each program that needs root, so
  // the rest runs as the account: it never needs the `sudo sh -c` wrapping,
  // which only the migrations profile grants.
  const perProgram = execOpts.asAccount === true || hasSudoMark(line) || isExactOp(execOpts.op ?? null)
  const wrapped = !perProgram && needsSudo
  let finalCommand = line
  if (perProgram) finalCommand = resolveSudo(line, needsSudo)
  else if (wrapped) finalCommand = `sudo sh -c ${shellEscape(line)}`

  // The barrier judges the line as it reaches the node: marks resolved, before
  // the `sudo sh -c` wrapping a restricted account adds around a whole script.
  const verdict = judgeNodeCommand(execOpts.op, line, perProgram ? finalCommand : line)
  if (isRefusal(verdict)) {
    await recordRefusal(verdict, { connectionId, host: nodeIp })
    return refusalResult(verdict)
  }

  const direct = () => sendOverSsh2({
    host: nodeIp, port, user, key, password, passphrase, command: finalCommand, timeoutMs,
    inactivityMs: execOpts.inactivityMs, onData: execOpts.onData, stdin: execOpts.stdin,
  }).then(r => explainSudoRefusal(r, wrapped))

  // The orchestrator answers once at the end and takes no stdin, so a
  // streaming call or one feeding stdin cannot go through it.
  if (execOpts.onData !== undefined || execOpts.inactivityMs !== undefined || execOpts.stdin !== undefined) return direct()
  // Community has no orchestrator: nobody to ask, the command goes over ssh2.
  if (!hasOrchestrator()) return direct()

  // 1. Try orchestrator, 2. ssh2 when it says so.
  const relayed = await relayThroughOrchestrator({ connectionId, access, finalCommand, line, timeoutMs, execOpts, verdict, wrapped })
  return relayed === "ssh2" ? direct() : relayed
}

interface RelayContext {
  connectionId: string
  access: NodeSshAccess
  finalCommand: string
  line: string
  timeoutMs: number
  execOpts: SSHExecOpts
  verdict: Verdict
  wrapped: boolean
}

/**
 * Run the command through the orchestrator. "ssh2" when the caller should run
 * it over its own SSH connection instead: the orchestrator was never reached,
 * or it refused a command that may still go another way (mayFallBack).
 */
async function relayThroughOrchestrator(c: RelayContext): Promise<SSHResult | "ssh2"> {
  const { host: nodeIp, port, user, key, password, passphrase } = c.access
  try {
    const body: Record<string, unknown> = { host: nodeIp, port, user, command: c.finalCommand, connectionId: c.connectionId, op: c.verdict.op }
    if (key) body.key = key
    if (password) body.password = password
    if (passphrase) body.passphrase = passphrase

    const res = await fetch(`${ORCHESTRATOR_URL}/api/v1/ssh/exec`, {
      method: "POST",
      headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(c.timeoutMs),
      dispatcher: orchestratorExecDispatcher,
    } as RequestInit)

    if (res.ok) {
      const data = await res.json()
      console.log(`[ssh] executed via orchestrator on ${safeLog(nodeIp)}`)
      return explainSudoRefusal({ success: data.success !== false, output: data.output, error: data.error }, c.wrapped)
    }
    return await orchestratorRefusal(c, res)
  } catch (err) {
    return orchestratorFailure(err, c)
  }
}

/** The orchestrator answered with an error: what the caller gets, or "ssh2". */
async function orchestratorRefusal(c: RelayContext, res: Response): Promise<SSHResult | "ssh2"> {
  const err = await res.json().catch(() => ({}))
  const errMsg = err?.error || res.statusText
  // The orchestrator's license refusal is not a whitelist miss: re-running a
  // write over ssh2 would bypass it. A read the caller vouched for may go on.
  if (err?.code === "CONNECTION_LICENSE_EXCLUDED") {
    if (!c.execOpts.readOnly) throw await licenseExcludedError(c.connectionId)
    // A read the orchestrator does not count as one (an older orchestrator):
    // say why, rather than report the catalogs as disagreeing.
    return { success: false, error: errMsg }
  }
  if (!(errMsg.includes('not allowed') || errMsg.includes('not permitted') || res.status === 403)) {
    return { success: false, error: errMsg }
  }
  // A refusal is final for a command of the catalog: running it over ssh2
  // would undo the orchestrator's check (roadmap#107). The frontend accepted
  // it, so the two catalogs disagree: say so. Only a transitional migration
  // command still goes over ssh2, as before the catalog.
  if (!mayFallBack(c.verdict)) {
    await recordRefusal({ op: c.verdict.op, line: c.line, reason: "orchestrator" }, { connectionId: c.connectionId, host: c.access.host })
    return refusalResult({ op: c.verdict.op, reason: "orchestrator" })
  }
  console.log(`[ssh] orchestrator rejected a ${c.verdict.ok ? c.verdict.kind : "unlisted"} command (${c.verdict.op ?? "no operation"}), running it over ssh2 for ${safeLog(c.access.host)}`)
  return "ssh2"
}

/** The call to the orchestrator failed: what the caller gets, or "ssh2". */
function orchestratorFailure(err: unknown, c: RelayContext): SSHResult | "ssh2" {
  if (err instanceof PveLicenseExcludedError) throw err
  // A fetch timeout (AbortSignal.timeout) is NOT "unreachable": the orchestrator
  // may have already run, or be running, the command. Re-running it over ssh2
  // would risk a second multi-hour operation, so surface the timeout instead of
  // falling through (#445). Only a genuine connection failure falls back.
  if (isOrchestratorTimeoutError(err)) {
    return { success: false, error: `orchestrator SSH timeout (${Math.round(c.timeoutMs / 1000)}s)` }
  }
  // Same for a response lost after the request went out: only a request that
  // never reached the orchestrator is safe to replay over ssh2 (#1076).
  if (!isOrchestratorNotReachedError(err)) {
    return { success: false, error: `orchestrator connection lost while the command may still be running: ${(err as Error)?.message ?? String(err)}` }
  }
  // Orchestrator unreachable – fall through to ssh2
  console.log(`[ssh] orchestrator unavailable, falling back to ssh2 for ${safeLog(c.access.host)}`)
  return "ssh2"
}

/**
 * Whether a command the orchestrator refused may still run over ssh2: only a
 * transitional migration command (its family is not in the catalog yet),
 * never a command of an exact operation.
 */
export function mayFallBack(verdict: Verdict): boolean {
  return verdict.ok && verdict.kind === "transitional"
}

/** What the ssh2 path takes: connection, command, and its streaming controls. */
export interface DirectExecOpts {
  host: string
  port: number
  user: string
  key?: string
  password?: string
  passphrase?: string
  timeoutMs?: number
  inactivityMs?: number
  onData?: (chunk: string) => void
  /** Written to the command's stdin, which is then closed. */
  stdin?: string
}

/**
 * Execute a command over SSH using the ssh2 library directly, after the
 * barrier (lib/ssh/barrier) let it through. `connectionId`, when the caller
 * knows it, goes into the record of a refusal.
 */
export async function executeSSHDirect(opts: DirectExecOpts & { command: string; op: SshOp; connectionId?: string }): Promise<SSHResult> {
  const { command, connectionId, op, ...rest } = opts
  const verdict = judgeNodeCommand(op, command)

  if (isRefusal(verdict)) {
    await recordRefusal(verdict, { connectionId, host: opts.host })
    return refusalResult(verdict)
  }

  return sendOverSsh2({ ...rest, command })
}

/**
 * The ssh2 transport itself. Never exported: every caller goes through the
 * barrier first (executeSSH, executeSSHDirect).
 */
async function sendOverSsh2(opts: DirectExecOpts & { command: string }): Promise<SSHResult> {
  const algorithms = await hostKeyAlgorithms(opts.host, opts.port)

  return new Promise((resolve) => {
    const conn = new Client()
    // Absolute cap for the whole SSH operation (connect + exec + stream).
    // Long-running commands (e.g. multi-GB dd writes) pass a large timeoutMs;
    // falls back to 30s for plain execs. This is the backstop — the keepalive
    // (buildConnectConfig) and the optional inactivity guard catch a dead/stalled
    // transfer long before this fires.
    const overallTimeoutMs = clampTimerMs(opts.timeoutMs ?? 30_000)

    // Set by the host-key verifier when it refuses the key. ssh2 reports that
    // rejection as a bare "Handshake failed" on the error event, so without
    // this the caller could not tell a key to confirm from a network problem.
    let refused: { refusal: HostKeyRefusal; message: string } | null = null

    // Single-settle guard: whichever of close/error/timeout/inactivity happens
    // first wins and tears down both timers + the connection.
    let settled = false
    let inactivity: { bump: () => void; clear: () => void } | null = null
    const settle = (r: SSHResult) => {
      if (settled) return
      settled = true
      clearTimeout(absTimeout)
      inactivity?.clear()
      conn.end()
      resolve(r)
    }

    const absTimeout = setTimeout(
      () => settle({ success: false, error: `SSH connection timeout (${Math.round(overallTimeoutMs / 1000)}s)` }),
      overallTimeoutMs,
    )
    if (opts.inactivityMs && opts.inactivityMs > 0) {
      const ims = opts.inactivityMs
      inactivity = createInactivityTimer(ims, () =>
        settle({ success: false, error: `SSH inactivity timeout (${Math.round(ims / 1000)}s with no output)` }),
      )
    }

    conn.on("ready", () => {
      // codeql[js/command-line-injection] — commands are built server-side, not from direct user input
      conn.exec(opts.command, (err, stream) => {
        if (err) {
          settle({ success: false, error: err.message })
          return
        }

        if (opts.stdin !== undefined) stream.end(opts.stdin)

        let stdout = ""
        let stderr = ""
        // Any byte of output is "activity": reset the inactivity guard and
        // forward the chunk to the live-progress callback (if any).
        const onChunk = (s: string) => {
          inactivity?.bump()
          opts.onData?.(s)
        }

        stream.on("data", (data: Buffer) => {
          const s = data.toString()
          stdout += s
          onChunk(s)
        })
        stream.stderr.on("data", (data: Buffer) => {
          const s = data.toString()
          stderr += s
          onChunk(s)
        })
        stream.on("close", (code: number | null | undefined, signal?: string) => {
          if (code === 0) {
            console.log(`[ssh] executed via ssh2 on ${safeLog(opts.host)}`)
            settle({ success: true, output: stdout.trim(), error: stderr.trim() || undefined })
          } else {
            // Preserve stdout on non-zero exit so callers can surface full
            // script output in error diagnostics. Previously stdout was
            // discarded and we only returned stderr or "Exit code N", which
            // blinded us when a script redirected stderr to stdout with 2>&1.
            settle({ success: false, output: stdout.trim(), error: stderr.trim() || exitFailureText(code, signal) })
          }
        })
      })
    })

    conn.on("error", (err) => settle(refused
      ? { success: false, error: refused.message, hostKey: refused.refusal }
      : { success: false, error: err.message }))

    // Handle keyboard-interactive auth (used by ESXi and some other hosts)
    conn.on("keyboard-interactive", (_name, _instructions, _instructionsLang, prompts, finish) => {
      if (opts.password && prompts.length > 0) {
        finish([opts.password])
      } else {
        finish([])
      }
    })

    conn.connect(buildConnectConfig({
      ...opts,
      hostKeyAlgorithms: algorithms,
      onRefusal: (refusal, message) => { refused = { refusal, message } },
    }) as any)
  })
}
