import { NextResponse } from 'next/server'

import { pveFetch } from '@/lib/proxmox/client'
import { isVmConfigNotFoundError } from '@/lib/proxmox/locateVm'
import { fetchTaskLog, fetchTaskLogTail, TASK_LOG_MAX_LINES } from '@/lib/proxmox/taskLog'
import { migrationPlan, mirrorsLocalDisks, type MigrationPlan } from '@/lib/tasks/migrationPlan'
import { isMoveTaskType, isTaskLogEnd, parseDurationSec, parseMoveProgress, PVE_DURATION, upidStartSec } from '@/lib/tasks/moveProgress'
import { extractTaskFailureReason, extractTaskWarning } from '@/lib/proxmox/taskFailureReason'
import { taskExit } from '@/lib/proxmox/taskExit'
import { getConnectionById, type PveConn } from '@/lib/connections/getConnection'
import { formatBytes as formatSize } from '@/utils/format'
import { buildNodeResourceId, buildVmResourceId, checkPermission, PERMISSIONS } from "@/lib/rbac"
import { assertVmid } from '@/lib/ssh/validate'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { getPrincipal, type Principal } from '@/lib/auth/principal'
import { findVmMetaByVmid } from '@/lib/cache/vmMetaCache'
import { prisma } from '@/lib/db/prisma'
import { checkTenantGuestScope } from '@/lib/vdc/guestScope'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { withAudit } from '@/lib/audit/withAudit'
import { isFormerGuestTask, tenantGuestEnds } from '@/lib/tasks/guestEnds'
import { findStoredTask, type StoredTask } from '@/lib/tasks/history'
import { redactHostNamesIn, tenantHostNames } from '@/lib/vdc/hostNames'

export const runtime = 'nodejs'

/**
 * Release the source VM's migration lock after a successful migration. Used
 * after both "exit OK" and "completed with warnings" task outcomes — the logic
 * is the same so it lives in one place to prevent the drift that bit us in the
 * KRAEMER cross-migration regression (2026-04-25).
 *
 * IMPORTANT: this handler must NEVER delete the source VM. Deletion (when the
 * user requested it) is owned SOLELY by the server-side watcher
 * (watchMigrationAndCleanup in cross-cluster-watcher.ts, fired by the
 * remote-migrate route). Having this task-route path also issue the DELETE
 * raced the watcher into two PVE destroy tasks, one of which failed with
 * "Configuration file '.../qemu-server/<vmid>.conf' does not exist" (issue #556).
 *
 * Behaviours:
 *  - Intra-cluster qmigrate: PVE removes the source .conf automatically.
 *    Reading it returns 500 "Configuration file does not exist". We detect
 *    that and return silently — no spurious warnings.
 *  - Cross-cluster migration: best-effort release of the migrate lock via SSH,
 *    idempotent with the watcher's own unlock.
 */
async function handleSourceVmCleanupAfterMigration(args: {
  connection: PveConn
  connectionId: string
  node: string
  vmid: string
  /** `lxc` for a vzmigrate task, `qemu` otherwise. */
  guestType: 'qemu' | 'lxc'
}): Promise<void> {
  const { connection, connectionId, node, vmid, guestType } = args
  // vmid comes from the PVE task status `id`; re-derive it before it can reach
  // the `qm/pct unlock ${vmid}` shell command below (defence-in-depth against a
  // crafted upstream task id).
  let safeVmid: string
  try {
    safeVmid = assertVmid(vmid)
  } catch {
    console.warn(`[task-api] skipping cleanup: invalid vmid ${JSON.stringify(vmid)}`)
    return
  }
  let vmConfig: any
  try {
    vmConfig = await pveFetch<any>(
      connection,
      `/nodes/${encodeURIComponent(node)}/${guestType}/${encodeURIComponent(vmid)}/config`
    )
  } catch (err: any) {
    if (isVmConfigNotFoundError(err)) {
      // Intra-cluster qmigrate already cleaned the source up.
      return
    }
    console.warn(`[task-api] Could not read source guest ${vmid} config:`, err?.message)
    return
  }

  if (vmConfig?.lock) {
    try {
      const { executeSSH } = await import('@/lib/ssh/exec')
      const { resolveNodeSshEndpoint } = await import('@/lib/ssh/node-endpoint')
      const nodeIp = await resolveNodeSshEndpoint(connection, node)
      const { guestUnlockCommand } = await import('@/lib/ssh/nodeCommands')
      const result = await executeSSH(connectionId, nodeIp, guestUnlockCommand(guestType, safeVmid), undefined, { op: 'guest.unlock' })
      if (result.success) {
        console.log(`[task-api] Auto-unlocked ${guestType === 'lxc' ? 'container' : 'VM'} ${vmid} on ${node} after cross-cluster migration`)
      } else {
        console.warn(`[task-api] SSH unlock failed for guest ${vmid}:`, result.error)
      }
    } catch (unlockErr: any) {
      console.warn(`[task-api] Could not auto-unlock guest ${vmid}:`, unlockErr?.message)
    }
  }
}

type TaskStatus = {
  status: string
  exitstatus?: string
  type?: string
  id?: string
  node?: string
  user?: string
  starttime?: number
  endtime?: number
  pid?: number
}

type TaskLogEntry = {
  n: number
  t: string
}

type DiskProgress = {
  name: string
  totalBytes: number
  transferredBytes: number
  completed: boolean
  lastUpdateTime: number // secondes depuis début
  speed: number // bytes/s
}

type MigrationState = {
  phase: 'init' | 'storage' | 'live' | 'finalizing' | 'completed'
  disks: Map<string, DiskProgress>
  liveTransferred: number
  liveTotalSize: number
  liveSpeed: number
  totalTransferred: number
  totalSize: number
  currentSpeed: number
  averageSpeed: number
  eta: number // secondes restantes
  message: string
}

function formatDuration(seconds: number): string {
  if (seconds < 0) return '—'
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
  
return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
}

function parseSize(value: string, unit: string): number {
  const num = Number.parseFloat(value)
  const unitLower = (unit || '').toLowerCase()

  if (unitLower === 'b' || unitLower === '') return num
  if (unitLower === 'k' || unitLower === 'kib' || unitLower === 'kb') return num * 1024
  if (unitLower === 'm' || unitLower === 'mib' || unitLower === 'mb') return num * 1024 * 1024
  if (unitLower === 'g' || unitLower === 'gib' || unitLower === 'gb') return num * 1024 * 1024 * 1024
  if (unitLower === 't' || unitLower === 'tib' || unitLower === 'tb') return num * 1024 * 1024 * 1024 * 1024

return num
}


function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec <= 0) return '—'
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KiB/s`
  if (bytesPerSec < 1024 * 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MiB/s`
  
return `${(bytesPerSec / (1024 * 1024 * 1024)).toFixed(1)} GiB/s`
}

// One read of the guest configuration per followed migration and per minute,
// shared by every poll of every viewer; an unreadable one is not retried sooner.
const PLAN_CONFIG_TTL_MS = 60_000
const planConfigs = new Map<string, { expiresAt: number; config: Promise<Record<string, unknown> | null> }>()

function planConfig(connection: PveConn, node: string, vmid: string, upid: string): Promise<Record<string, unknown> | null> {
  const now = Date.now()
  for (const [key, entry] of planConfigs) if (entry.expiresAt <= now) planConfigs.delete(key)

  const key = `${connection.id}:${upid}`
  const known = planConfigs.get(key)
  if (known) return known.config

  const config = pveFetch<Record<string, unknown>>(connection, `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/config`)
    .catch((e: unknown) => {
      console.warn('[task-api] No size for the disks of a migrating guest:', vmid, e instanceof Error ? e.message : e)
      return null
    })
  planConfigs.set(key, { expiresAt: now + PLAN_CONFIG_TTL_MS, config })

  return config
}

/** What a running live migration with local disks moves in all; undefined for any other one. */
async function planOfRunningMigration(connection: PveConn, node: string, status: TaskStatus, upid: string, logs: TaskLogEntry[]): Promise<MigrationPlan | undefined> {
  const lines = logs.map(l => l?.t || '')
  if (status.type !== 'qmigrate' || !status.id || !mirrorsLocalDisks(lines)) return undefined

  const config = await planConfig(connection, node, status.id, upid)

  return config ? migrationPlan(lines, config) : undefined
}

function parseMigrationProgress(logs: TaskLogEntry[], plan?: MigrationPlan): { progress: number; message: string; speed: string; eta: string } {
  if (!logs || !Array.isArray(logs) || logs.length === 0) {
    return { progress: 0, message: 'Starting...', speed: '', eta: '' }
  }

  const state: MigrationState = {
    phase: 'init',
    disks: new Map(),
    liveTransferred: 0,
    liveTotalSize: 0,
    liveSpeed: 0,
    totalTransferred: 0,
    totalSize: 0,
    currentSpeed: 0,
    averageSpeed: 0,
    eta: -1,
    message: 'Starting...'
  }

  // Regex patterns
  const transferRegex = new RegExp(
    String.raw`((?:scsi|virtio|ide|sata|efidisk)\d+|drive-\S+):\s*transferred\s+([\d.]+)\s*([a-z_]\w*)\s+of\s+([\d.]+)\s*([a-z_]\w*)\s*\(([\d.]+)%\)(?:\s+in\s+(${PVE_DURATION}))?`,
    'i',
  )
  const diskReadyRegex = /(drive-\S+(?!\S)|scsi\d+(?!\d)|virtio\d+(?!\d)|ide\d+(?!\d)|sata\d+(?!\d)|efidisk\d+(?!\d))\D*(\d[\d.]*)\s*([a-z_]\w*)\b.*ready$/i
  const liveProgressRegex = /migration active.*?transferred\s+([\d.]+)\s*([a-z_]\w*)\s+of\s+([\d.]+)\s*([a-z_]\w*)\s+VM-state,?\s*([\d.]+)\s*([a-z_]\w*)\/s/i
  const avgSpeedRegex = /average migration speed:\s*([\d.]+)\s*([a-z_]\w*)\/s/i
  const finishedRegex = /migration finished successfully/i
  const liveStartRegex = /starting online\/live migration/i
  const liveCompletedRegex = /migration (completed|status: completed)/i
  const mirrorReadyRegex = /all 'mirror' jobs are ready/i
  const switchingRegex = /switching mirror jobs to actively synced mode/i
  // Offline cross-cluster (storage_migrate / ZFS replication) patterns.
  // The online NBD path emits "drive-scsiN: transferred X of Y" lines we
  // already match above; the offline path runs `zfs send` into a tunnel and
  // surfaces a different log shape. PVE's pve-storage announces the
  // estimated size up-front and confirms the destination volume id once the
  // import settles, so we track both per-disk size and per-disk completion
  // even when no per-second zfs send -v output is captured to the task log.
  const zfsEstimatedRegex = /(?:full|incremental) send of \S+\/(?:vm|base|subvol)-\d+-(disk-\d+)(?:@\S+)? estimated size is\s+([\d.]+)\s*([KMGT]?)/i
  const zfsTimeProgressRegex = /^\d{2}:\d{2}:\d{2}\s+([\d.]+)(?:\s*([KMGT]))?\s+\S+\/(?:vm|base|subvol)-\d+-(disk-\d+)/i
  const volumeImportedRegex = /volume\s+'[^']*:(?:vm|base|subvol)-\d+-(disk-\d+)'\s+is\s+'[^']+'\s+on the target/i
  const remoteMigrateStartRegex = /starting (?:remote )?(?:storage )?migration/i

  let startTime = 0

  for (const entry of logs) {
    const text = entry?.t || ''

    // Extraire le timestamp si présent (format: 2026-01-23 15:42:29)
    const timeMatch = /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/.exec(text)

    if (timeMatch && startTime === 0) {
      startTime = new Date(timeMatch[1]).getTime() / 1000
    }

    // Fin de migration
    if (finishedRegex.test(text)) {
      state.phase = 'completed'
      state.message = 'Migration completed successfully'
      continue
    }

    // Progression transfert disque
    const transferMatch = transferRegex.exec(text)

    if (transferMatch) {
      const diskName = transferMatch[1].replace(/^drive-/, '')
      const transferred = parseSize(transferMatch[2], transferMatch[3])
      const total = parseSize(transferMatch[4], transferMatch[5])
      const timeInSec = parseDurationSec(transferMatch[7] || '') ?? 0

      const existingDisk = state.disks.get(diskName)
      const prevTransferred = existingDisk?.transferredBytes || 0
      const prevTime = existingDisk?.lastUpdateTime || 0

      // Calculer la vitesse pour ce disque
      let speed = 0

      if (timeInSec > 0 && transferred > 0) {
        speed = transferred / timeInSec
      } else if (timeInSec > prevTime && transferred > prevTransferred) {
        speed = (transferred - prevTransferred) / (timeInSec - prevTime)
      }

      state.disks.set(diskName, {
        name: diskName,
        totalBytes: total,
        transferredBytes: transferred,
        completed: transferred >= total,
        lastUpdateTime: timeInSec,
        speed: speed
      })

      state.phase = 'storage'
      state.currentSpeed = speed
      state.message = `${diskName}: ${formatSize(transferred)} / ${formatSize(total)}`
      continue
    }

    // Disque ready
    const readyMatch = diskReadyRegex.exec(text)

    if (readyMatch) {
      const diskName = readyMatch[1]
      const disk = state.disks.get(diskName)

      if (disk) {
        disk.completed = true
        disk.transferredBytes = disk.totalBytes
      }

      continue
    }

    // Tous les mirrors prêts
    if (mirrorReadyRegex.test(text)) {
      state.message = 'Disks synchronized'
      continue
    }

    // Switching to active sync
    if (switchingRegex.test(text)) {
      state.message = 'Active sync...'
      continue
    }

    // Début migration live
    if (liveStartRegex.test(text)) {
      state.phase = 'live'
      state.currentSpeed = 0
      state.message = 'Live memory migration...'
      continue
    }

    // Progression migration live
    const liveMatch = liveProgressRegex.exec(text)

    if (liveMatch) {
      state.phase = 'live'
      state.liveTransferred = parseSize(liveMatch[1], liveMatch[2])
      state.liveTotalSize = parseSize(liveMatch[3], liveMatch[4])
      state.liveSpeed = parseSize(liveMatch[5], liveMatch[6])
      state.currentSpeed = state.liveSpeed
      state.message = `Memory: ${formatSize(state.liveTransferred)} / ${formatSize(state.liveTotalSize)}`
      continue
    }

    // Vitesse moyenne
    const avgMatch = avgSpeedRegex.exec(text)

    if (avgMatch) {
      state.averageSpeed = parseSize(avgMatch[1], avgMatch[2])
      continue
    }

    // Migration live terminée
    if (liveCompletedRegex.test(text)) {
      state.phase = 'finalizing'
      state.message = 'Finalizing...'
      continue
    }

    // Messages génériques
    if (text.includes('starting migration of VM')) {
      state.message = 'Starting migration...'
    } else if (text.includes('starting storage migration')) {
      state.phase = 'storage'
      state.message = 'Storage migration...'
    } else if (text.includes('stopping NBD')) {
      state.phase = 'finalizing'
      state.message = 'Cleaning up...'
    }

    // ── Offline cross-cluster (zfs send / storage_migrate) ──
    // Per-disk total size announced before the transfer kicks off.
    const zfsEstMatch = zfsEstimatedRegex.exec(text)
    if (zfsEstMatch) {
      const diskName = zfsEstMatch[1]
      const total = parseSize(zfsEstMatch[2], zfsEstMatch[3] || 'b')
      const existing = state.disks.get(diskName)
      state.disks.set(diskName, {
        name: diskName,
        totalBytes: total,
        transferredBytes: existing?.transferredBytes || 0,
        completed: existing?.completed || false,
        lastUpdateTime: existing?.lastUpdateTime || 0,
        speed: existing?.speed || 0,
      })
      state.phase = 'storage'
      state.message = `${diskName}: starting (${formatSize(total)})`
      continue
    }

    // Per-second `zfs send -v` progress lines (rare — PVE doesn't always
    // capture stderr to the task log, but parse them when present).
    const zfsTimeMatch = zfsTimeProgressRegex.exec(text)
    if (zfsTimeMatch) {
      const sent = parseSize(zfsTimeMatch[1], zfsTimeMatch[2] || 'b')
      const diskName = zfsTimeMatch[3]
      const disk = state.disks.get(diskName)
      if (disk && sent > disk.transferredBytes) {
        disk.transferredBytes = sent
        state.phase = 'storage'
        state.message = `${diskName}: ${formatSize(sent)} / ${formatSize(disk.totalBytes)}`
      }
      continue
    }

    // Disk import settled on the target — mark this disk fully transferred.
    // For ZFS we already know the total size from `estimated size`. For
    // other storage types we may not, so synthesize a 1-byte total so the
    // disk still contributes to "N of M completed" math (we'd otherwise
    // ignore it because totalBytes=0).
    const volumeImportedMatch = volumeImportedRegex.exec(text)
    if (volumeImportedMatch) {
      const diskName = volumeImportedMatch[1]
      const existing = state.disks.get(diskName)
      const totalBytes = existing?.totalBytes || 1
      state.disks.set(diskName, {
        name: diskName,
        totalBytes,
        transferredBytes: totalBytes,
        completed: true,
        lastUpdateTime: existing?.lastUpdateTime || 0,
        speed: existing?.speed || 0,
      })
      state.phase = 'storage'
      state.message = `${diskName} imported on target`
      continue
    }

    if (remoteMigrateStartRegex.test(text)) {
      state.phase = 'storage'
      if (state.message === 'Starting...') state.message = 'Storage migration...'
      continue
    }
  }

  // Calcul des totaux
  let totalBytes = 0
  let transferredBytes = 0

  state.disks.forEach(disk => {
    totalBytes += disk.totalBytes
    transferredBytes += disk.transferredBytes
  })

  // The disks whose copy has not begun, and the memory, which goes last: a
  // short transfer may never log its size.
  plan?.disks.forEach((bytes, name) => {
    if (!state.disks.has(name)) totalBytes += bytes
  })
  const ramBytes = state.liveTotalSize || plan?.ramBytes || 0
  totalBytes += ramBytes
  // Zero pages are not counted as transferred: once done, the memory is whole.
  transferredBytes += state.phase === 'finalizing' || state.phase === 'completed' ? ramBytes : state.liveTransferred

  state.totalSize = totalBytes
  state.totalTransferred = transferredBytes

  // Calcul de la progression globale
  let progress = 0

  if (state.phase === 'completed') {
    progress = 100
  } else if (totalBytes > 0) {
    // Progression basée sur les bytes transférés
    const baseProgress = (transferredBytes / totalBytes) * 100

    // Ajuster selon la phase (la finalisation prend peu de temps)
    if (state.phase === 'finalizing') {
      progress = Math.min(Math.max(baseProgress, 95), 99) // 100 only once Proxmox says it is over
    } else {
      progress = baseProgress * 0.95 // Laisser 5% pour la finalisation
    }
  }

  // Proxmox copies one disk at a time, then the memory: the speed is the one of
  // the newest line, never an average with the disks already copied.
  if (state.averageSpeed > 0) state.currentSpeed = state.averageSpeed

  // Calcul ETA
  let eta = -1

  if (state.currentSpeed > 0 && totalBytes > transferredBytes) {
    const remainingBytes = totalBytes - transferredBytes

    eta = remainingBytes / state.currentSpeed
  }

  // Formater le message final
  let finalMessage = state.message

  if (state.phase === 'storage' || state.phase === 'live') {
    if (totalBytes > 0) {
      finalMessage = `Transfer: ${formatSize(transferredBytes)} / ${formatSize(totalBytes)}`
    }
  }

  return {
    progress: Math.min(Math.round(progress * 10) / 10, 100),
    message: finalMessage,
    speed: state.currentSpeed > 0 ? formatSpeed(state.currentSpeed) : '',
    eta: eta > 0 ? formatDuration(eta) : ''
  }
}

/** A disk or volume move (roadmap#196): the newest transfer line, its throughput and what is left. */
function parseMoveTaskProgress(logs: TaskLogEntry[], elapsedSec: number): { progress: number; message: string; speed: string; eta: string } {
  const p = parseMoveProgress(logs.map(l => l?.t || ''), { elapsedSec })
  if (!p) return { progress: 0, message: '', speed: '', eta: '' }

  return {
    progress: Math.round(p.percent * 10) / 10,
    message: p.doneBytes !== null && p.totalBytes !== null ? `Transfer: ${formatSize(p.doneBytes)} / ${formatSize(p.totalBytes)}` : '',
    speed: p.bytesPerSec ? formatSpeed(p.bytesPerSec) : '',
    eta: p.etaSec ? formatDuration(p.etaSec) : '',
  }
}

/**
 * ?tail=1&from=N: the progress of a running task from the end of its log
 * only, for lists that draw a progress bar per row (roadmap#196). One window
 * read per poll once the caller passes back the `total` it got; no status
 * read, the closing "TASK ..." line says the task ended.
 */
async function tailProgressResponse(connection: PveConn, node: string, upid: string, fromParam: string | null) {
  const from = Math.min(Math.max(Number.parseInt(fromParam || '0', 10) || 0, 0), TASK_LOG_MAX_LINES)
  try {
    const { lines, total } = await fetchTaskLogTail(connection, node, upid, from)
    const texts = lines.map(l => l?.t || '')
    const started = upidStartSec(upid)
    const elapsedSec = started ? Math.max(0, Math.floor(Date.now() / 1000) - started) : undefined

    return NextResponse.json({ upid, total, finished: isTaskLogEnd(texts), progress: parseMoveProgress(texts, { elapsedSec }) })
  } catch (e: any) {
    return NextResponse.json({ error: `Failed to read task log: ${e?.message || e}` }, { status: 502 })
  }
}

function parseGenericProgress(logs: TaskLogEntry[]): { progress: number; message: string; speed: string; eta: string } {
  if (!logs || !Array.isArray(logs) || logs.length === 0) {
    return { progress: 0, message: '', speed: '', eta: '' }
  }

  let progress = 0
  // Default message is empty so the frontend can distinguish "task that
  // reports progress" (message is non-empty) from "task that doesn't"
  // (vncproxy, qmstart, etc.). The previous 'In progress...' default made
  // every running task show a misleading progress section with an animated
  // bar at 0% even when no progress data existed.
  let message = ''
  let speed = ''
  let eta = ''

  const progressRegex = /(?<!\d)(\d+(?:\.\d+)?)\s*%/
  const transferRegex = /transferred\s+([\d.]+)\s*([a-z_]\w*)\s+of\s+([\d.]+)\s*([a-z_]\w*)/i
  const speedRegex = /(?<![\d.])([\d.]+)\s*([A-Za-z_]\w*)\/s/
  // wget-style: "  5% 2.22M 4m16s" or "12% 15.3M 1m02s"
  const wgetProgressRegex = /(?<!\d)(\d+)%\s+([\d.]+)([KMG])\s+(\d+[hm]\d+[ms]|\d+[hms])/

  for (const entry of logs) {
    const text = entry?.t || ''

    const progressMatch = progressRegex.exec(text)

    if (progressMatch) {
      const pct = Number.parseFloat(progressMatch[1])

      if (pct > progress) {
        progress = pct
      }
    }

    const transferMatch = transferRegex.exec(text)

    if (transferMatch) {
      message = `Transfer: ${transferMatch[1]} ${transferMatch[2]} / ${transferMatch[3]} ${transferMatch[4]}`
    }

    const speedMatch = speedRegex.exec(text)

    if (speedMatch) {
      speed = `${speedMatch[1]} ${speedMatch[2]}/s`
    }

    // Parse wget-style speed + ETA (e.g., "5% 2.22M 4m16s")
    const wgetMatch = wgetProgressRegex.exec(text)

    if (wgetMatch) {
      const unitMap: Record<string, string> = { K: 'KiB/s', M: 'MiB/s', G: 'GiB/s' }
      speed = `${wgetMatch[2]} ${unitMap[wgetMatch[3]] || wgetMatch[3] + '/s'}`
      eta = wgetMatch[4]
    }

    if (text.includes('TASK OK')) {
      progress = 100
      message = 'Completed successfully'
    }
  }

  return { progress, message, speed, eta }
}

const TASK_OUTSIDE = 'Task outside your vDC scope'

/** `UPID:node:pid:pstart:starttime:type:id:user:`: its node, its task type, and its guest when the id is a vmid. */
function parseTaskUpid(upid: string): { node: string; type: string; vmid: string | null } | null {
  const parts = upid.split(':')
  if (parts[0] !== 'UPID' || !parts[1]) return null
  return { node: parts[1], type: parts[5] || '', vmid: /^\d+$/.test(parts[6] || '') ? parts[6] : null }
}

/** Guest types a task type can be about: qm* a VM, vz* a container (vzdump, like any other type, either). */
function taskGuestTypes(taskType: string): Array<'qemu' | 'lxc'> {
  if (taskType.startsWith('qm')) return ['qemu']
  if (taskType.startsWith('vz') && taskType !== 'vzdump') return ['lxc']
  return ['qemu', 'lxc']
}

/** vm.view on one guest of the connection, on `node`, for each type the task may be about. */
async function mayViewGuestOn(connectionId: string, node: string, types: string[], vmid: string): Promise<boolean> {
  for (const type of types) {
    if (!(await checkPermission(PERMISSIONS.VM_VIEW, 'vm', buildVmResourceId(connectionId, node, type, vmid)))) return true
  }
  return false
}

/**
 * vm.view on the guest a task names: on the node the UPID names, else on the
 * node the inventory has it on now. A migration, a DRS or HA relocation moves
 * the guest after its task ran, and vm and pool/tag grants match the guest
 * where it lives (the RBAC metadata index is keyed on its current node).
 */
async function mayViewTaskGuest(connectionId: string, node: string, taskType: string, vmid: string): Promise<boolean> {
  const types = taskGuestTypes(taskType)
  if (await mayViewGuestOn(connectionId, node, types, vmid)) return true
  const tenantId = (await getPrincipal()).principal?.tenantId
  const current = findVmMetaByVmid(connectionId, vmid, tenantId)?.node
  return !!current && current !== node && (await mayViewGuestOn(connectionId, current, types, vmid))
}

/**
 * A session follows a task when it may view the task's connection, or the
 * guest its UPID names (vm.view; pool and tag grants resolve in
 * checkPermission), or its node (node.view): a vm-, pool- or node-scoped
 * user keeps polling the tasks of what it sees (#378), a grant on another
 * connection opens nothing. The task is read on the URL node, so the guest
 * and node fallbacks need the UPID node to be that node. Anything but a 403
 * (401: no session) is final.
 */
async function checkSessionTaskAccess(connectionId: string, node: string, upid: string): Promise<Response | null> {
  const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW, 'connection', connectionId)
  if (!denied || denied.status !== 403) return denied
  const task = parseTaskUpid(upid)
  if (task?.node !== node) return denied
  if (task.vmid && (await mayViewTaskGuest(connectionId, node, task.type, task.vmid))) return null
  return (await checkPermission(PERMISSIONS.NODE_VIEW, 'node', buildNodeResourceId(connectionId, node))) ? denied : null
}

/**
 * Whether the caller journaled the UPID, i.e. started the task: a token in its
 * own apitoken.write line (as `upid`, or among the `upids` of a multi-task
 * answer), a session in the audit line of a guest deletion by its tenant
 * (which records the destroy task it started).
 */
async function startedByCaller(principal: Principal, upid: string): Promise<boolean> {
  const upidMatch = [
    { details: { path: ['upid'], equals: upid } },
    { details: { path: ['upids'], array_contains: [upid] } },
  ]
  if (principal.kind === 'token' && !principal.tokenId) return false
  // Only lines whose UPID the server wrote itself: some audit lines carry
  // request fields in their details, and a tenant could plant any UPID there.
  const where = principal.kind === 'token'
    ? { action: 'apitoken.write', apiTokenId: principal.tokenId, tenantId: principal.tenantId, OR: upidMatch }
    : { action: 'delete', resourceType: { in: ['qemu', 'lxc'] }, tenantId: principal.tenantId, details: { path: ['upid'], equals: upid } }
  const row = await prisma.auditLog.findFirst({ where, select: { id: true } })
  return row !== null
}

/**
 * A vDC tenant, token or session, only follows the tasks of its own guests, or
 * the tasks it started itself (the destroy task of a guest that is gone, for
 * one): a task of another tenant's guest on a shared provider connection stays
 * hidden, as in the running-task list. Every other tenant kind passes. A task
 * the guest check cannot confine (its UPID names another node than the URL
 * one, or no guest) is judged on the tenant kind alone: refused to a vDC
 * tenant, unless it is its own task on that node. A lookup that fails is a
 * 503, never a pass.
 */
async function taskOutsideVdcScope(
  principal: Principal, connection: PveConn, connectionId: string, node: string, upid: string,
): Promise<Response | null> {
  const task = parseTaskUpid(upid)
  const sameNode = task?.node === node
  const outside = () => NextResponse.json({ error: TASK_OUTSIDE }, { status: 403 })
  try {
    if (!sameNode || !task?.vmid) {
      const infra = await getTenantInfrastructureScope(principal.tenantId, { ignoreVdcContext: true })
      if (infra.kind !== 'iaas') return null
      return sameNode && (await startedByCaller(principal, upid)) ? null : outside()
    }
    const refused = await checkTenantGuestScope(principal.tenantId, connection, connectionId, null, node, task.vmid, true)
    // null: inside the vDC, or not a vDC tenant. The VMID may still be one given again.
    // 404 is a guest gone (or another tenant's): its destroy task may be ours.
    if (!refused) {
      const former = isFormerGuestTask(await tenantGuestEnds(connection, connectionId, principal.tenantId), task.vmid, upidStartSec(upid))
      return former && !(await startedByCaller(principal, upid)) ? outside() : null
    }
    // A 503 (scope unverifiable) is returned as is.
    if ((refused.status !== 403 && refused.status !== 404)) return refused
    return (await startedByCaller(principal, upid)) ? null : outside()
  } catch {
    return NextResponse.json({ error: 'Unable to verify guest vDC scope' }, { status: 503 })
  }
}

/**
 * End of a finished task. PVE's task status carries no end time, so it is
 * read from the node's task list (filtered on the start second); without it
 * the duration of a finished task kept growing with "now".
 */
async function finishedTaskEndtime(connection: any, node: string, upid: string, starttime: number): Promise<number | undefined> {
  try {
    const tasks = await pveFetch<{ upid: string; endtime?: number }[]>(
      connection,
      `/nodes/${encodeURIComponent(node)}/tasks?source=archive&since=${starttime}&until=${starttime}&limit=50`
    )

    return Array.isArray(tasks) ? tasks.find(t => t.upid === upid)?.endtime : undefined
  } catch {
    return undefined
  }
}

function warningMessage(logged: string | null): string {
  return logged ? `Completed with warnings: ${logged}` : 'Completed with warnings'
}

/**
 * A task read from ProxCenter's copy (#1225) when its node cannot answer:
 * the node is down or gone, but the task's row and the end of its log, kept
 * when it failed, are still known.
 */
function storedTaskResponse(t: StoredTask, node: string) {
  const start = Math.floor(Date.parse(t.startTime) / 1000)
  const end = t.endTime ? Math.floor(Date.parse(t.endTime) / 1000) : null
  const lines = t.logTail && t.logTail !== '-' ? t.logTail.split('\n') : []
  const finished = !!t.status
  const exit = finished ? taskExit(t.status) : null
  const durationSec = end ? end - start : 0
  const log = lines.map((line, i) => ({ n: i + 1, t: line }))
  const reason = exit === 'failed' ? extractTaskFailureReason(log) || t.status : null
  const logged = exit === 'warnings' ? extractTaskWarning(log) : null
  let message = ''

  if (exit === 'ok') message = 'Completed successfully'
  else if (exit === 'warnings') message = warningMessage(logged)
  else if (exit === 'failed') message = `Failed: ${reason}`

  return {
    upid: t.upid,
    node,
    type: t.type || null,
    id: t.guestId || null,
    user: t.user || null,
    status: finished ? 'stopped' : 'unknown',
    exitstatus: t.status || null,
    failureReason: reason,
    warning: exit === 'warnings' ? logged || t.status : null,
    starttime: start,
    endtime: end,
    duration: end ? formatDuration(durationSec) : '',
    durationSec,
    progress: finished ? 100 : 0,
    message,
    speed: '',
    eta: '',
    totalLogLines: lines.length,
    logs: log,
    fromHistory: true,
  }
}

/**
 * The task as its caller may read it: a vDC tenant reads no host name in the
 * log, the exit status, the failure reason or the warning. `upid` and `node` stay whole,
 * the client sends them back to follow the task.
 */
async function taskForCaller<T extends { exitstatus: string | null; failureReason: string | null; warning: string | null; message: string; logs: { n: number; t: string }[] }>(task: T) {
  const hostNames = await tenantHostNames()
  if (!hostNames) return task

  return {
    ...redactHostNamesIn(task, ['exitstatus', 'failureReason', 'warning', 'message'], hostNames),
    logs: task.logs.map(line => redactHostNamesIn(line, ['t'], hostNames)),
  }
}

async function handler(
  req: Request,
  { params, principal }: { params: Promise<{ connectionId: string; node: string; upid: string }>; principal?: Principal }
) {
  try {
    // Next already decoded the segment once; a UPID never holds a "%".
    const { connectionId, node, upid: decodedUpid } = await params

    // Tokens are judged on the connection of the task. Sessions may also
    // reach it through the guest or the node it names (#378).
    const isToken = principal?.kind === 'token'
    const denied = isToken
      ? await checkPermission(PERMISSIONS.CONNECTION_VIEW, 'connection', connectionId)
      : await checkSessionTaskAccess(connectionId, node, decodedUpid)
    if (denied) return denied

    const connection = await getConnectionById(connectionId)

    if (!connection) {
      return NextResponse.json({ error: 'Connection not found' }, { status: 404 })
    }

    // The session's own tenant, the one its grants were just judged in.
    const caller = isToken ? principal : (await getPrincipal()).principal
    if (caller) {
      const outside = await taskOutsideVdcScope(caller, connection, connectionId, node, decodedUpid)
      if (outside) return outside
    }

    const query = new URL(req.url).searchParams
    if (query.get('tail') === '1') return tailProgressResponse(connection, node, decodedUpid, query.get('from'))

    // Reading a finished migration releases the source lock (SSH qm/pct unlock):
    // a token only triggers that side effect when it may migrate.
    const mayReleaseMigrationLock = !isToken || !!principal.scopes?.includes('vms:migrate')

    let status: TaskStatus

    try {
      status = await pveFetch<TaskStatus>(
        connection,
        `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(decodedUpid)}/status`
      )
    } catch (e: any) {
      console.error('Failed to fetch task status:', e)
      const stored = await findStoredTask(connectionId, node, decodedUpid)

      if (stored) return NextResponse.json(await taskForCaller(storedTaskResponse(stored, node)))

      return NextResponse.json({ error: `Failed to fetch task status: ${e.message}` }, { status: 500 })
    }

    // ?log=0 (an API client that only waits for the outcome, roadmap#265):
    // the log of a running or successful task is not read from Proxmox at
    // all; any other still is, for its failure reason or its warning. ?summary=1 still
    // reads it: the in-app action cards show the progress parsed from it.
    const notClean = status?.status === 'stopped' && status?.exitstatus !== 'OK'
    const readLog = query.get('log') !== '0' || notClean
    let logs: TaskLogEntry[] = []

    if (readLog) {
      try {
        logs = await fetchTaskLog(connection, node, decodedUpid) as TaskLogEntry[]
      } catch (e: any) {
        console.warn('Failed to fetch task logs:', e.message)
      }
    }

    const now = Math.floor(Date.now() / 1000)
    const startTime = status?.starttime || now
    const listedEnd = status?.status === 'stopped' && !status.endtime && status.starttime
      ? await finishedTaskEndtime(connection, node, decodedUpid, status.starttime)
      : undefined
    const endTime = status?.endtime || listedEnd || (status?.status === 'stopped' ? now : undefined)
    const duration = endTime ? endTime - startTime : now - startTime

    let progressData: { progress: number; message: string; speed: string; eta: string }
    // #926: why a failed task failed, read from its log; null otherwise.
    let failureReason: string | null = null
    // What PVE warned about when the task ended on "WARNINGS: n"; null otherwise.
    let warning: string | null = null
    const failWith = (exit: string) => {
      failureReason = extractTaskFailureReason(logs) || exit || null
      return `Failed: ${failureReason || 'unknown error'}`
    }

    if (status?.status === 'stopped') {
      const exit = status?.exitstatus || ''
      let message: string

      if (exit === 'OK') {
        message = 'Completed successfully'
        const taskType = status?.type || ''
        const vmid = status?.id || ''
        if (mayReleaseMigrationLock && vmid && (taskType === 'qmigrate' || taskType.includes('migrate'))) {
          await handleSourceVmCleanupAfterMigration({
            connection, connectionId, node, vmid, guestType: taskType === 'vzmigrate' ? 'lxc' : 'qemu',
          })
        }
      } else if (taskExit(exit) === 'warnings') {
        // No source clean-up after a migration here: it only follows a clean end.
        const logged = extractTaskWarning(logs)
        warning = logged || exit
        message = warningMessage(logged)
      } else if (exit.includes('received interrupt') || exit.includes('interrupted by user')) {
        message = 'Task stopped by user'
      } else if (exit.includes('migration problems') || exit.includes('migration finished with problems')) {
        // Cross-cluster migration: cleanup errors (nbdstop/resume) after successful transfer
        // Check if the actual migration completed by looking at logs
        const logText = logs.map(l => l.t).join('\n')
        const migrationActuallyCompleted = logText.includes('migration status: completed') || logText.includes('migration completed')
        if (migrationActuallyCompleted) {
          message = 'Migration completed (with cleanup warnings)'
          const taskType = status?.type || ''
          const vmid = status?.id || ''
          if (mayReleaseMigrationLock && vmid && (taskType === 'qmigrate' || taskType.includes('migrate'))) {
            await handleSourceVmCleanupAfterMigration({
              connection, connectionId, node, vmid, guestType: taskType === 'vzmigrate' ? 'lxc' : 'qemu',
            })
          }
        } else {
          message = failWith(exit)
        }
      } else {
        message = failWith(exit)
      }

      progressData = {
        progress: 100,
        message,
        speed: '',
        eta: ''
      }
    } else {
      const taskType = status?.type || ''

      if (taskType.includes('migrate') || taskType === 'qmigrate' || taskType === 'vzmigrate') {
        progressData = parseMigrationProgress(logs, await planOfRunningMigration(connection, node, status, decodedUpid, logs))
      } else if (isMoveTaskType(taskType)) {
        progressData = parseMoveTaskProgress(logs, duration)
      } else {
        progressData = parseGenericProgress(logs)
      }
    }

    // Send at most 5000 log lines to the frontend to avoid huge payloads
    // ?summary=1 (lists that only want the outcome) skips the lines entirely.
    const MAX_FRONTEND_LOGS = query.get('summary') === '1' || query.get('log') === '0' ? 0 : 5000
    const totalLogLines = logs.length
    const truncatedLogs = totalLogLines > MAX_FRONTEND_LOGS
      ? logs.slice(totalLogLines - MAX_FRONTEND_LOGS)
      : logs

    const response = {
      upid: decodedUpid,
      node,
      type: status?.type || null,
      id: status?.id || null,
      user: status?.user || null,
      status: status?.status || 'unknown',
      exitstatus: status?.exitstatus || null,
      failureReason,
      warning,
      starttime: status?.starttime || null,
      endtime: status?.endtime || listedEnd || null,
      duration: formatDuration(duration),
      durationSec: duration,
      progress: progressData.progress,
      message: progressData.message,
      speed: progressData.speed,
      eta: progressData.eta,
      totalLogLines,
      logs: truncatedLogs.map(l => ({ n: l?.n || 0, t: l?.t || '' }))
    }

    return NextResponse.json(await taskForCaller(response))
  } catch (error: any) {
    console.error('Error in task details API:', error)

return NextResponse.json(
      { error: error?.message || 'Server error' },
      { status: 500 }
    )
  }
}

async function handleDelete(
  req: Request,
  { params }: { params: Promise<{ connectionId: string; node: string; upid: string }> }
) {
  try {
    const { connectionId, node, upid } = await params

    const denied = await checkPermission(PERMISSIONS.NODE_MANAGE, "connection", connectionId)
    if (denied) return denied

    // Next already decoded the segment once.
    const decodedUpid = upid

    const connection = await getConnectionById(connectionId)

    if (!connection) {
      return NextResponse.json({ error: 'Connection not found' }, { status: 404 })
    }

    await pveFetch(
      connection,
      `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(decodedUpid)}`,
      { method: 'DELETE' }
    )

    return NextResponse.json({ success: true })
  } catch (error: any) {
    console.error('Error stopping task:', error)

    return NextResponse.json(
      { error: error?.message || 'Failed to stop task' },
      { status: 500 }
    )
  }
}

export const GET = withPublicApiGuard("task-status", handler)

export const DELETE = withAudit({ category: 'nodes', resourceType: 'task', resourceParam: 'upid' }, handleDelete)
