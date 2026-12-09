import { applyRestorePlan, rollbackPrereqsOnSource, type CcmRestorePlan } from '@/lib/migration/ccm-prereqs'
import { asRoot, hasSudoMark, resolveSudo } from '@/lib/ssh/sudo'
import { pveFetch } from '@/lib/proxmox/client'
import { decideUnreferencedDiskPurge, keptVolumesNote } from '@/lib/proxmox/unreferencedDisks'
import { decryptSecret } from '@/lib/crypto/secret'
import { getTenantPrisma } from '@/lib/tenant'
import { resolveNodeSshEndpoint } from '@/lib/ssh/node-endpoint'
import { resolveSshTargetPort, sshTargetHost, type SshTarget } from '@/lib/ssh/node-endpoint-core'
import { executeSSHDirect, shellEscape, type SSHResult } from '@/lib/ssh/exec'
import { assertVmid } from '@/lib/ssh/validate'
import type { PveConn } from '@/lib/connections/getConnection'
import { safeLog } from '@/lib/log/sanitize'
import { forgetCachedGuest } from '@/lib/cache/inventoryCache'
import { refreshCachedGuests } from '@/lib/cache/guestSetRefresh'
import { cleanSourceLeftovers } from '@/lib/migration/sourceLeftovers'
import { orchestratorHeaders } from '@/lib/orchestrator/headers'
import { ORCHESTRATOR_URL } from '@/lib/orchestrator/url'

const POLL_INTERVAL_MS = 2_000
const MAX_POLL_ATTEMPTS = 10_800 // ~6h, enough for multi-TB cross-cluster transfers

type WatcherOpts = {
  connectionId: string
  tenantId: string
  sourceConn: PveConn
  sourceNode: string
  vmid: string
  upid: string
  deleteSource: boolean
  guestType?: string
  targetConn?: PveConn
  targetNode?: string
  targetVmid?: string
  restore?: (CcmRestorePlan & { rollbackOnFailure?: boolean }) | undefined
  /**
   * The task itself deletes the source (`remote_migrate` with `delete=1`), the
   * path taken when SSH is not available on the source connection: the
   * watcher then removes what Proxmox leaves behind (pool, ACLs, firewall,
   * backup jobs) instead of unlocking and deleting over SSH.
   */
  nativeDelete?: boolean
  /** The pool the source guest was in, read before the migration: PVE no longer lists it once the guest is gone. */
  sourcePool?: string | null
  /** Task status poll interval, POLL_INTERVAL_MS when unset. */
  pollIntervalMs?: number
  /** Called on every poll, so a caller can show it is still watching (vDC moves, #1335). */
  onPoll?: () => void | Promise<void>
}

/**
 * How the watched migration ended. `completed`: the guest is on the target
 * (the source may still exist when its unlock or delete failed, see
 * `sourceLeft`). `failed`: PVE ended the task without a completed transfer.
 * `timeout`: the task outlived the watch.
 */
export type WatcherOutcome =
  | { outcome: 'completed'; sourceLeft: boolean }
  | { outcome: 'failed'; exitstatus: string }
  | { outcome: 'timeout' }
  | { outcome: 'invalid' }

/**
 * SSH runner that does not rely on the HTTP request session context.
 * The high-level executeSSH() in @/lib/ssh/exec reads credentials via
 * getSessionPrisma(), which depends on cookies — those are gone once the
 * POST /remote-migrate response has returned and this watcher is running
 * detached. We resolve SSH creds using the tenantId captured at request
 * time, then reuse orchestrator-first + ssh2-direct fallback.
 */
async function runSshForWatcher(
  connectionId: string,
  tenantId: string,
  target: SshTarget,
  command: string,
  timeoutMs = 30_000,
): Promise<SSHResult> {
  const prisma = getTenantPrisma(tenantId)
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
    return { success: false, error: 'SSH not enabled for this connection' }
  }

  const nodeIp = sshTargetHost(target)
  const port = await resolveSshTargetPort(prisma, connectionId, target, connection.sshPort)
  const user = connection.sshUser || 'root'

  let key: string | undefined
  let password: string | undefined
  let passphrase: string | undefined
  const authMethod = connection.sshAuthMethod || (connection.sshKeyEnc ? 'key' : 'password')

  if (authMethod === 'key' && connection.sshKeyEnc) {
    try { key = decryptSecret(connection.sshKeyEnc) } catch { /* decrypt failure falls through */ }
  } else if (authMethod === 'password' && connection.sshPassEnc) {
    try { password = decryptSecret(connection.sshPassEnc) } catch { /* decrypt failure falls through */ }
  } else {
    if (connection.sshKeyEnc) { try { key = decryptSecret(connection.sshKeyEnc) } catch { /* ignore */ } }
    if (connection.sshPassEnc) {
      try {
        const decrypted = decryptSecret(connection.sshPassEnc)
        if (key) passphrase = decrypted
        else password = decrypted
      } catch { /* ignore */ }
    }
  }

  // Same rule as executeSSH: a marked command escalates per program, an
  // unmarked one keeps the `sudo sh -c` wrapping; never sudo for root.
  const needsSudo = !!connection.sshUseSudo && user !== 'root'
  const finalCommand = hasSudoMark(command)
    ? resolveSudo(command, needsSudo)
    : needsSudo ? `sudo sh -c ${shellEscape(command)}` : command

  try {
    const body: Record<string, unknown> = { host: nodeIp, port, user, command: finalCommand }
    if (key) body.key = key
    if (password) body.password = password
    if (passphrase) body.passphrase = passphrase

    const res = await fetch(`${ORCHESTRATOR_URL}/api/v1/ssh/exec`, {
      method: 'POST',
      headers: await orchestratorHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (res.ok) {
      const data = await res.json()
      return { success: data.success !== false, output: data.output, error: data.error }
    }
  } catch {
    // orchestrator unreachable, fall through to direct ssh2
  }

  return executeSSHDirect({ host: nodeIp, port, user, key, password, passphrase, command: finalCommand, timeoutMs })
}

/** True when the guest's configuration reads without a lock (false when it cannot be read). */
async function lockGone(conn: PveConn, node: string, kind: 'qemu' | 'lxc', vmid: string): Promise<boolean> {
  try {
    const config = await pveFetch<any>(conn, `/nodes/${encodeURIComponent(node)}/${kind}/${encodeURIComponent(vmid)}/config`)
    return !!config && !config.lock
  } catch {
    return false
  }
}

/**
 * Watch a cross-cluster migration task to completion and run post-migration
 * cleanup: SSH unlock + optional source delete, or, when the task deleted the
 * source itself (`nativeDelete`), removal of what it left behind.
 *
 * Runs fully server-side so the cleanup is guaranteed even if the user
 * closes the browser tab, navigates away, or the tab is throttled in the
 * background. The POST /remote-migrate handler fires this as a detached
 * promise right after kicking off the PVE migration.
 *
 * Idempotent with the UI-polling cleanup that still runs inside
 * GET /tasks/[upid]/route.ts: qm/pct unlock is a no-op when the guest is
 * already unlocked, and DELETE responds 404 when the guest is already gone.
 */
export async function watchMigrationAndCleanup(opts: WatcherOpts): Promise<WatcherOutcome> {
  const { connectionId, tenantId, sourceConn, sourceNode, vmid, upid, deleteSource, guestType, targetConn, targetNode, targetVmid, restore } = opts
  const kind = guestType === 'lxc' ? 'lxc' : 'qemu'
  const tag = `[migrate-watcher:${safeLog(vmid)}]`

  // Defence in depth: the remote-migrate route already validates vmid, but
  // re-derive it here so the value interpolated into `qm/pct unlock ${vmid}` below
  // can never carry shell metacharacters even if a future caller forgets to.
  let safeVmid: string
  try {
    safeVmid = assertVmid(vmid)
  } catch {
    console.warn(`${tag} invalid vmid, skipping cleanup`)
    return { outcome: 'invalid' }
  }

  console.log(`${tag} started (deleteSource=${deleteSource}${opts.nativeDelete ? ' by the task' : ''}, upid=${safeLog(upid)})`)

  let taskStatus: any = null
  const pollMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS
  const maxPolls = Math.ceil((MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS) / pollMs)
  for (let i = 0; i < maxPolls; i++) {
    try {
      await opts.onPoll?.()
    } catch { /* a heartbeat failure must not stop the watch */ }
    try {
      taskStatus = await pveFetch<any>(
        sourceConn,
        `/nodes/${encodeURIComponent(sourceNode)}/tasks/${encodeURIComponent(upid)}/status`,
      )
      if (taskStatus?.status === 'stopped') break
    } catch (e: any) {
      // Transient PVE / network errors — keep polling. Log every ~60s.
      if (i % 30 === 0) console.warn(`${tag} status poll transient error:`, e?.message)
    }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }

  if (taskStatus?.status !== 'stopped') {
    console.warn(`${tag} timed out waiting for migration task to finish`)
    if (restore?.capture && restore.rollbackOnFailure !== false) {
      const { restored, errors } = await rollbackPrereqsOnSource(sourceConn, restore.capture)
      if (restored.length > 0) console.log(`${tag} rolled back on source: ${restored.join(', ')}`)
      for (const err of errors) console.warn(`${tag} rollback failed: ${safeLog(err)}`)
    }
    return { outcome: 'timeout' }
  }

  const exitstatus = String(taskStatus?.exitstatus || '')
  let shouldCleanup = exitstatus === 'OK'

  // "migration problems" / "migration finished with problems" still warrant
  // cleanup when the data + state transfer actually completed (the error
  // comes from the post-transfer nbdstop/resume phase).
  if (!shouldCleanup && (exitstatus.includes('migration problems') || exitstatus.includes('migration finished with problems'))) {
    try {
      const logs = await pveFetch<any[]>(
        sourceConn,
        `/nodes/${encodeURIComponent(sourceNode)}/tasks/${encodeURIComponent(upid)}/log?limit=5000`,
      )
      const logText = (logs || []).map((l: any) => l?.t || '').join('\n')
      shouldCleanup = logText.includes('migration status: completed') || logText.includes('migration completed')
    } catch { /* couldn't fetch logs, keep shouldCleanup = false */ }
  }

  if (!shouldCleanup) {
    console.log(`${tag} migration ended with exit=${exitstatus || 'unknown'}, skipping cleanup`)
    if (restore?.capture && restore.rollbackOnFailure !== false) {
      const { restored, errors } = await rollbackPrereqsOnSource(sourceConn, restore.capture)
      if (restored.length > 0) console.log(`${tag} rolled back on source: ${restored.join(', ')}`)
      for (const err of errors) console.warn(`${tag} rollback failed: ${safeLog(err)}`)
    }
    return { outcome: 'failed', exitstatus }
  }

  // roadmap#192: the guest now lives on the target cluster; its cached
  // inventories show it on the next reload, not after the TTL.
  if (targetConn) await refreshCachedGuests(targetConn.id, targetConn, { type: kind, vmid: targetVmid || vmid })

  let sourceGone = false
  let unlocked = false
  try {
    const vmConfig = await pveFetch<any>(
      sourceConn,
      `/nodes/${encodeURIComponent(sourceNode)}/${kind}/${encodeURIComponent(vmid)}/config`,
    )
    if (vmConfig?.lock) {
      const endpoint = await resolveNodeSshEndpoint(sourceConn, sourceNode)
      const result = await runSshForWatcher(connectionId, tenantId, endpoint, asRoot(`${kind === 'lxc' ? 'pct' : 'qm'} unlock ${safeVmid}`))
      if (result.success) {
        console.log(`${tag} auto-unlocked ${kind === 'lxc' ? 'container' : 'VM'} on ${sourceNode}`)
        unlocked = true
      } else if (await lockGone(sourceConn, sourceNode, kind, vmid)) {
        // The task status route releases the same lock when the task viewer
        // is open (lab 09/12): two unlocks at once, one fails on the config
        // lock while the guest ends up unlocked all the same.
        console.log(`${tag} lock released meanwhile on ${sourceNode}`)
        unlocked = true
      } else {
        console.warn(`${tag} SSH unlock failed: ${result.error}`)
      }
    } else {
      unlocked = true
    }
  } catch (e: any) {
    const msg = String(e?.message || '')
    // PVE answers a guest it removed with a 500 "Configuration file ... does
    // not exist", not a 404: the migration's own delete=1 does exactly that.
    if (msg.includes('404') || /Configuration file .* does not exist/.test(msg)) {
      console.log(`${tag} source ${kind === 'lxc' ? 'container' : 'VM'} already gone`)
      sourceGone = true
    } else {
      console.warn(`${tag} could not read source VM config:`, msg)
    }
  }

  if (restore && (restore.restoreHa || restore.restoreReplication) && targetConn) {
    const { restored, errors } = await applyRestorePlan(targetConn, restore, {
      vmid: targetVmid || vmid,
      type: kind,
      node: targetNode,
    })
    if (restored.length > 0) console.log(`${tag} restored on target: ${restored.join(', ')}`)
    for (const err of errors) console.warn(`${tag} target restore failed: ${safeLog(err)}`)
    if (errors.length > 0) return { outcome: 'completed', sourceLeft: !sourceGone }
  }

  if (sourceGone) {
    if (opts.nativeDelete) {
      const { cleaned, left } = await cleanSourceLeftovers(sourceConn, { node: sourceNode, type: kind, vmid: safeVmid, pool: opts.sourcePool })
      console.log(`${tag} source deleted by the migration task; leftovers removed: ${cleaned.join(', ') || 'none'}`)
      for (const line of left) console.warn(`${tag} leftover kept: ${safeLog(line)}`)
      forgetCachedGuest(connectionId, kind, vmid)
    }

    return { outcome: 'completed', sourceLeft: false }
  }

  if (deleteSource && unlocked) {
    try {
      // A target storage the source also reaches got the copy under this
      // VMID (vm-<vmid>-disk-N): unreferenced here, it is the target's disk.
      const disks = await decideUnreferencedDiskPurge({ conn: sourceConn, connectionId, node: sourceNode, type: kind, vmid })
      await pveFetch(
        sourceConn,
        `/nodes/${encodeURIComponent(sourceNode)}/${kind}/${encodeURIComponent(vmid)}?purge=1${disks.destroyUnreferenced ? '&destroy-unreferenced-disks=1' : ''}`,
        { method: 'DELETE' },
      )
      console.log(`${tag} deleted source ${kind === 'lxc' ? 'container' : 'VM'} on ${sourceNode}`)
      const kept = keptVolumesNote(disks)
      if (kept) console.warn(`${tag} ${kept}`)
      forgetCachedGuest(connectionId, kind, vmid)
      return { outcome: 'completed', sourceLeft: false }
    } catch (e: any) {
      const msg = String(e?.message || '')
      if (msg.includes('404')) {
        console.log(`${tag} source ${kind === 'lxc' ? 'container' : 'VM'} already gone`)
        return { outcome: 'completed', sourceLeft: false }
      }
      console.warn(`${tag} could not delete source ${kind === 'lxc' ? 'container' : 'VM'}:`, msg)
    }
  } else if (deleteSource && !unlocked) {
    console.warn(`${tag} cannot delete source ${kind === 'lxc' ? 'container' : 'VM'}: unlock failed, manual cleanup needed`)
  }

  return { outcome: 'completed', sourceLeft: true }
}
