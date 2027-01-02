import { NextResponse } from "next/server"

import { applyMaxfilesTranslation } from "@/lib/backups/prune"
import { buildSharedVzdumpParams, planBackupRunDispatch, vzdumpRunBody, type VmLocation } from "@/lib/backups/runDispatch"
import { invalidateBackupRuns } from "@/lib/backups/vzdumpRunsService"
import { namespaceMismatchResponse } from "@/lib/backups/pbsNamespace"
import { jobTargetError } from "@/lib/backups/jobTargets"
import { pveFetch } from "@/lib/proxmox/client"
import { getConnectionById } from "@/lib/connections/getConnection"
import { buildStorageResourceId, checkPermission, getRequestStorageGrantPerimeter, PERMISSIONS, type StorageGrantPerimeter } from "@/lib/rbac"
import { getCurrentTenantId } from "@/lib/tenant"
import { getTenantInfrastructureScope, maskingScope } from "@/lib/tenant/infraScope"
import { getAllowedJobPools, isJobOwnedByTenantPools, validateTenantJobBody, validateTenantJobInfra } from "@/lib/vdc/backupJobs"
import { denyJobGuestsOutsideBackupRight, jobSelection } from "@/lib/backups/jobGuestScope"
import { withPublicApiGuard } from "@/lib/api-tokens/routeGuard"
import { withAudit } from "@/lib/audit/withAudit"
import { vdcBackupQuotaRefusal } from "@/lib/vdc/backupUsage"
import { cpuBusy, cpuHeld } from "@/lib/vdc/cpuKeep"
import { zoneTagsBusy, zoneTagsHeld } from "@/lib/microseg/zoneTags"

/**
 * Connection-level RBAC check with the storage-scope fallback (issue #921): a
 * caller granted `permission` on some storages of this connection only never
 * matches the connection. They get through here and `outsideJobStorage` then
 * holds them to the storage the job writes to, once the job is loaded.
 */
async function checkJobPermission(
  permission: string,
  connectionId: string,
): Promise<{ denied: NextResponse | null; perimeter: StorageGrantPerimeter | null }> {
  const denied = await checkPermission(permission, "connection", connectionId)
  if (!denied) return { denied: null, perimeter: null }
  const perimeter = await getRequestStorageGrantPerimeter(connectionId, permission)
  if (perimeter?.restricted && perimeter.storages.size > 0) return { denied: null, perimeter }
  return { denied, perimeter: null }
}

/** 403 when a storage-scoped caller reaches a job writing to a storage they were not granted. */
function outsideJobStorage(job: any, perimeter: StorageGrantPerimeter | null, permission: string): NextResponse | null {
  if (!perimeter?.restricted) return null
  if (typeof job?.storage === 'string' && perimeter.storages.has(job.storage)) return null
  return NextResponse.json({ error: `Permission denied: ${permission}` }, { status: 403 })
}

/**
 * Tenant ownership check used by every per-job endpoint. Loads the job
 * from PVE and verifies its `pool` matches one of the tenant's vDCs on
 * this connection. Returns the loaded job (so the caller can reuse it
 * without a second roundtrip), or a Response to short-circuit with
 * 403/404 on denial.
 */
async function loadJobForTenant(conn: any, connectionId: string, jobId: string) {
  const tenantId = await getCurrentTenantId()
  // Object route (design ruling §5): full union — a deep link to another
  // vDC's resource must keep working in any view context.
  const scope = maskingScope(await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true }))
  const allowedPools = await getAllowedJobPools(tenantId, connectionId)
  let job: any
  try {
    job = await pveFetch<any>(conn, `/cluster/backup/${encodeURIComponent(jobId)}`)
  } catch (err: any) {
    const msg = String(err?.message || '')
    if (msg.includes('404') || msg.toLowerCase().includes('not found')) {
      return { error: NextResponse.json({ error: 'Job not found' }, { status: 404 }) }
    }
    throw err
  }
  if (allowedPools !== null && !isJobOwnedByTenantPools(job, allowedPools)) {
    // Don't leak the existence of foreign jobs — same 404 shape as a
    // truly missing job so probing is no more useful than guessing.
    return { error: NextResponse.json({ error: 'Job not found' }, { status: 404 }) }
  }
  return { job, allowedPools, scope }
}

export const runtime = "nodejs"

type RouteContext = {
  params: Promise<{ id: string; jobId: string }>
}

/**
 * GET /api/v1/connections/[id]/backup-jobs/[jobId]
 *
 * Récupère les détails d'un backup job
 */
async function getHandler(_req: Request, ctx: RouteContext) {
  try {
    const { id, jobId } = await ctx.params

    if (!id || !jobId) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }

    // RBAC check - permission de voir les backup jobs
    const { denied, perimeter } = await checkJobPermission(PERMISSIONS.BACKUP_JOB_VIEW, id)

    if (denied) return denied

    const conn = await getConnectionById(id)

    const owned = await loadJobForTenant(conn, id, jobId)
    if (owned.error) return owned.error
    const outside = outsideJobStorage(owned.job, perimeter, PERMISSIONS.BACKUP_JOB_VIEW)
    if (outside) return outside
    return NextResponse.json({ data: owned.job })
  } catch (e: any) {
    console.error("[backup-jobs] GET Error:", e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

/**
 * PUT /api/v1/connections/[id]/backup-jobs/[jobId]
 *
 * Modifie un backup job existant
 */
async function putHandler(req: Request, ctx: RouteContext) {
  try {
    const { id, jobId } = await ctx.params
    const body = await req.json()

    if (!id || !jobId) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }
    const targetError = jobTargetError(body)
    if (targetError) return NextResponse.json({ error: targetError }, { status: 400 })

    // RBAC check - permission de modifier les backup jobs
    const { denied, perimeter } = await checkJobPermission(PERMISSIONS.BACKUP_JOB_EDIT, id)

    if (denied) return denied

    // Moving the job onto another storage, or fleecing through one, takes
    // the right on that storage too (issue #921).
    for (const target of [
      typeof body.storage === 'string' && body.storage ? body.storage : null,
      body.fleecing && typeof body.fleecingStorage === 'string' && body.fleecingStorage ? body.fleecingStorage : null,
    ]) {
      if (!target) continue
      const targetDenied = await checkPermission(PERMISSIONS.BACKUP_JOB_EDIT, "storage", buildStorageResourceId(id, target))
      if (targetDenied) return targetDenied
    }

    const conn = await getConnectionById(id)

    // Tenant guard: must own the job before we let any field through.
    const owned = await loadJobForTenant(conn, id, jobId)
    if (owned.error) return owned.error
    const outside = outsideJobStorage(owned.job, perimeter, PERMISSIONS.BACKUP_JOB_EDIT)
    if (outside) return outside
    // A storage-scoped editor holds the destination, not the guests: the job
    // as edited must name its guests and each must carry vm.backup (issue #921).
    if (perimeter?.restricted) {
      const guests = (await pveFetch<any[]>(conn, `/cluster/resources?type=vm`)) || []
      const guestsDenied = await denyJobGuestsOutsideBackupRight(id, jobSelection(body, owned.job), guests)
      if (guestsDenied) return guestsDenied
    }
    // And: if the body changes the selection (selectionMode/pool/vmid),
    // re-validate against the tenant's pools to keep them inside their
    // own vDC. Provider has no extra restriction.
    if (owned.allowedPools !== null && (body.selectionMode || body.pool || body.vmids || body.excludedVmids)) {
      const validationError = validateTenantJobBody(body, owned.allowedPools)
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 403 })
      }
    }
    // Same guard on infra fields: storage / node / fleecingStorage /
    // namespace can each move the job out of the tenant's vDC if not
    // pinned, so re-validate any field the body actually carries.
    if (owned.allowedPools !== null && owned.scope !== null) {
      const infraError = validateTenantJobInfra(body, owned.scope, id)
      if (infraError) {
        return NextResponse.json({ error: infraError }, { status: 403 })
      }
    }

    // The PBS namespace is the storage's (storage.cfg), never a job option:
    // refuse one the target storage does not carry, ignore it otherwise.
    const nsError = await namespaceMismatchResponse(conn, body.storage || owned.job?.storage, body.namespace)
    if (nsError) return nsError

    // Construire les paramètres
    const params = new URLSearchParams()

    // Storage
    if (body.storage) {
      params.set('storage', body.storage)
    }

    // Schedule
    if (body.schedule !== undefined) {
      params.set('schedule', body.schedule)
    }

    // Node
    if (body.node !== undefined) {
      if (body.node) {
        params.set('node', body.node)
      } else {
        params.set('delete', 'node')
      }
    }

    // Mode
    if (body.mode) {
      params.set('mode', body.mode)
    }

    // Compression
    if (body.compress) {
      params.set('compress', body.compress)
    }

    // Sélection des VMs
    if (body.selectionMode === 'all') {
      params.set('all', '1')

      // Supprimer vmid si présent
      params.append('delete', 'vmid')
      params.append('delete', 'pool')

      if (body.excludedVmids && body.excludedVmids.length > 0) {
        params.set('exclude', body.excludedVmids.join(','))
      } else {
        params.append('delete', 'exclude')
      }
    } else if (body.selectionMode === 'include') {
      params.set('all', '0')
      params.append('delete', 'pool')
      params.append('delete', 'exclude')

      if (body.vmids?.length > 0) {
        params.set('vmid', body.vmids.join(','))
      }
    } else if (body.selectionMode === 'pool') {
      params.set('all', '0')
      params.append('delete', 'vmid')
      params.append('delete', 'exclude')

      if (body.pool) {
        params.set('pool', body.pool)
      }
    }

    // Enabled
    if (body.enabled !== undefined) {
      params.set('enabled', body.enabled ? '1' : '0')
    }

    // Commentaire
    if (body.comment !== undefined) {
      if (body.comment) {
        params.set('comment', body.comment)
      } else {
        params.append('delete', 'comment')
      }
    }

    // Mail
    if (body.mailto !== undefined) {
      if (body.mailto) {
        params.set('mailto', body.mailto)
      } else {
        params.append('delete', 'mailto')
      }
    }

    if (body.mailnotification) {
      params.set('mailnotification', body.mailnotification)
    }

    // Notification mode
    if (body.notificationMode) {
      params.set('notification-mode', body.notificationMode)
    }

    // Retention (prune-backups)
    if (!body.keepAll) {
      const parts: string[] = []
      if (body.keepLast) parts.push(`keep-last=${body.keepLast}`)
      if (body.keepHourly) parts.push(`keep-hourly=${body.keepHourly}`)
      if (body.keepDaily) parts.push(`keep-daily=${body.keepDaily}`)
      if (body.keepWeekly) parts.push(`keep-weekly=${body.keepWeekly}`)
      if (body.keepMonthly) parts.push(`keep-monthly=${body.keepMonthly}`)
      if (body.keepYearly) parts.push(`keep-yearly=${body.keepYearly}`)
      if (parts.length > 0) {
        params.set('prune-backups', parts.join(','))
      }
    }

    applyMaxfilesTranslation(params, body.maxfiles, owned.job?.['prune-backups'])

    // Note template
    if (body.notesTemplate) {
      params.set('notes-template', body.notesTemplate)
    }

    // Advanced options — only set if they have a value, never delete (PVE rejects delete for unknown options)
    if (body.bwlimit) params.set('bwlimit', body.bwlimit)
    if (body.zstd) params.set('zstd', body.zstd)
    if (body.ioWorkers) params.set('io-workers', body.ioWorkers)

    if (body.fleecing) {
      const fleeceParts = ['enabled=1']
      if (body.fleecingStorage) fleeceParts.push(`storage=${body.fleecingStorage}`)
      params.set('fleecing', fleeceParts.join(','))
    }

    if (body.repeatMissed !== undefined) {
      params.set('repeat-missed', body.repeatMissed ? '1' : '0')
    }

    if (body.pbsChangeDetectionMode && body.pbsChangeDetectionMode !== 'default') {
      params.set('pbs-change-detection-mode', body.pbsChangeDetectionMode)
    }

    // Mettre à jour
    const result = await pveFetch<any>(conn, `/cluster/backup/${encodeURIComponent(jobId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    })

    return NextResponse.json({
      data: result,
      message: 'Backup job updated successfully'
    })
  } catch (e: any) {
    console.error("[backup-jobs] PUT Error:", e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

/**
 * DELETE /api/v1/connections/[id]/backup-jobs/[jobId]
 *
 * Supprime un backup job
 */
async function deleteHandler(_req: Request, ctx: RouteContext) {
  try {
    const { id, jobId } = await ctx.params

    if (!id || !jobId) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }

    // RBAC check - permission de supprimer les backup jobs
    const { denied, perimeter } = await checkJobPermission(PERMISSIONS.BACKUP_JOB_DELETE, id)

    if (denied) return denied

    const conn = await getConnectionById(id)

    const owned = await loadJobForTenant(conn, id, jobId)
    if (owned.error) return owned.error
    const outside = outsideJobStorage(owned.job, perimeter, PERMISSIONS.BACKUP_JOB_DELETE)
    if (outside) return outside

    await pveFetch<any>(conn, `/cluster/backup/${encodeURIComponent(jobId)}`, {
      method: 'DELETE'
    })

    return NextResponse.json({
      message: 'Backup job deleted successfully'
    })
  } catch (e: any) {
    console.error("[backup-jobs] DELETE Error:", e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

/**
 * Guests a run reaches: the vmids each node is sent, plus the pool members
 * when a node is sent a whole selection. A pool run never carries the job's
 * exclude list (Proxmox only honours it with `all`), so every member counts.
 * At least one, so a selection that cannot be resolved here is still metered.
 */
function runGuestCount(entries: Array<{ selection: Record<string, string> }>, poolVmids: number[] | undefined): number {
  const guests = new Set<string>()
  for (const entry of entries) {
    const listed = entry.selection.vmid
    if (listed) {
      for (const v of listed.split(',')) if (v.trim()) guests.add(v.trim())
    } else {
      for (const v of poolVmids ?? []) guests.add(String(v))
    }
  }
  return Math.max(guests.size, 1)
}

/**
 * POST /api/v1/connections/[id]/backup-jobs/[jobId]
 *
 * Exécute immédiatement un backup job
 * Action: run
 */
async function postHandler(req: Request, ctx: RouteContext) {
  try {
    const { id, jobId } = await ctx.params
    const { searchParams } = new URL(req.url)
    const action = searchParams.get('action')

    if (!id || !jobId) {
      return NextResponse.json({ error: "Missing parameters" }, { status: 400 })
    }

    // RBAC check - permission d'exécuter les backup jobs
    const { denied, perimeter } = await checkJobPermission(PERMISSIONS.BACKUP_JOB_RUN, id)

    if (denied) return denied

    const conn = await getConnectionById(id)

    if (action === 'run') {
      // Proxmox has no "run job by id" endpoint: an immediate run must POST to
      // /nodes/{node}/vzdump, and vzdump is strictly node-local. We resolve the
      // node(s) that actually host the job's selection and issue one vzdump per
      // node, mirroring the scheduler. The old code sent the job to an
      // arbitrary nodes[0], so it backed up nothing when the guest lived on a
      // different node (issue #537).
      const owned = await loadJobForTenant(conn, id, jobId)
      if (owned.error) return owned.error
      const job = owned.job
      const outside = outsideJobStorage(job, perimeter, PERMISSIONS.BACKUP_JOB_RUN)
      if (outside) return outside

      const nodesList = (await pveFetch<any[]>(conn, `/nodes`)) || []
      const onlineNodes = nodesList
        .filter((n: any) => n.status === 'online')
        .map((n: any) => n.node)

      // Pinned jobs run exactly where configured and need no guest lookup.
      let vmLocations: VmLocation[] = []
      let poolVmids: number[] | undefined
      // A tenant's pinned pool job still needs its members: the backup quota
      // counts them (runGuestCount below).
      if (job.pool && (!job.node || owned.scope)) {
        const pool = await pveFetch<any>(conn, `/pools/${encodeURIComponent(job.pool)}`)
        poolVmids = (pool?.members || [])
          .map((m: any) => Number(m.vmid))
          .filter((n: number) => Number.isFinite(n))
      }
      if (!job.node) {
        const resources = (await pveFetch<any[]>(conn, `/cluster/resources?type=vm`)) || []
        vmLocations = resources
          .filter((r: any) => Number.isFinite(Number(r.vmid)))
          .map((r: any) => ({ vmid: Number(r.vmid), node: r.node, status: r.status }))
      }

      const { entries, unresolved } = planBackupRunDispatch({ job, vmLocations, onlineNodes, poolVmids })

      if (entries.length === 0) {
        const msg = unresolved.length > 0
          ? "Selected guests are not on an online node"
          : "No node available"
        return NextResponse.json({ error: msg }, { status: 400 })
      }

      // Backup quota of the vDC (maxBackups) for a tenant's run now: one
      // backup per guest the run reaches. Scheduled runs are never blocked.
      if (owned.scope) {
        // As for a backup of one guest: it would lock a guest whose tags or
        // CPU settings are not its own yet.
        const guests = poolVmids ?? String(job.vmid ?? '').split(',').filter(Boolean)
        if (guests.some(guest => zoneTagsHeld(id, guest))) return zoneTagsBusy()
        if (guests.some(guest => cpuHeld(id, guest))) return cpuBusy()
        const quotaDenied = await vdcBackupQuotaRefusal(await getCurrentTenantId(), id, conn, runGuestCount(entries, poolVmids), job.storage ? String(job.storage) : undefined)
        if (quotaDenied) return quotaDenied
      }

      // Replay the job's real options (retention, fleecing, notes, ...) on
      // every target node so a manual run matches the scheduled one.
      const shared = buildSharedVzdumpParams(job)

      const tasks: Array<{ node: string; upid: any }> = []
      const errors: Array<{ node: string; error: string }> = []
      for (const entry of entries) {
        const params = vzdumpRunBody(shared, entry.selection)
        try {
          const upid = await pveFetch<any>(conn, `/nodes/${encodeURIComponent(entry.node)}/vzdump`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params.toString(),
          })
          tasks.push({ node: entry.node, upid })
        } catch (err: any) {
          errors.push({ node: entry.node, error: err?.message || String(err) })
        }
      }

      // The run history must show the new tasks on the next poll (#1003).
      if (tasks.length > 0) invalidateBackupRuns(id)

      // Nothing started — surface the failure instead of silently doing nothing.
      if (tasks.length === 0) {
        const detail = errors.map((e) => `${e.node}: ${e.error}`).join('; ')
        return NextResponse.json({ error: detail || "Backup failed to start" }, { status: 502 })
      }

      return NextResponse.json({
        data: { tasks, errors, unresolved },
        message: `Backup job started on ${tasks.length} node(s)`,
      })
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 })
  } catch (e: any) {
    console.error("[backup-jobs] POST Error:", e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}

export const GET = withPublicApiGuard("backup-job-get", getHandler)
export const PUT = withAudit({ category: "backups", resourceType: "backup_job", resourceParam: "jobId" }, withPublicApiGuard("backup-job-update", putHandler))
export const DELETE = withAudit({ category: "backups", resourceType: "backup_job", resourceParam: "jobId" }, withPublicApiGuard("backup-job-delete", deleteHandler))
export const POST = withAudit({ category: "backups", resourceType: "backup_job", resourceParam: "jobId" }, withPublicApiGuard("backup-job-run", postHandler))
