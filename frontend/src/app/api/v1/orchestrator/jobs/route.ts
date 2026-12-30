import { NextResponse } from "next/server"

import { prisma as globalPrisma } from "@/lib/db/prisma"
import { getTenantConnectionIds } from "@/lib/tenant"
import { canMigrateConnections, maskingScope } from "@/lib/tenant/infraScope"
import { resolveCallerInfraScope } from "@/lib/tenant/iaasGuard"
import { checkPermission, getCurrentRbacInfraScope, PERMISSIONS } from "@/lib/rbac"
import { orchestratorHeaders } from "@/lib/orchestrator/headers"
import { TERMINAL_STATUSES, sourceTypeLabel } from "@/lib/tasks/sharedTask"
import { replicationJobStatus } from "@/lib/tasks/replicationJobStatus"
import { hostDrainJobRows } from "@/lib/tasks/hostDrainRows"
import { isJobInRbacScope } from "@/lib/tasks/jobVisibility"
import { capJobHistory, dedupeById } from "@/lib/tasks/jobListCap"
import { rollingUpdateNeutralDetail } from "@/lib/tasks/rollingUpdateDetail"
import { filterViewableDrains } from "@/lib/hostDrain/access"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"

export const runtime = "nodejs"


/**
 * How many DRS migrations may be asked for their real progress in one poll.
 *
 * The Task Center and the shared task footer both hit this route, the footer
 * from every page, so the fan-out has to stay bounded: a fleet-wide rebalance
 * must not turn one poll into dozens of orchestrator round trips. Rows beyond
 * the cap keep an unknown progress, which the footer renders as an
 * indeterminate bar.
 */
const MAX_DRS_PROGRESS_LOOKUPS = 8

/** Unfinished external migrations read in one poll (a bulk run holds at most 1000 guests). */
const MAX_UNFINISHED_MIGRATION_JOBS = 1000

/** Extract hostname from a baseUrl like "https://pve1.example.com:8006" */
function extractHostname(baseUrl: string): string {
  try {
    const u = new URL(baseUrl)
    return u.hostname
  } catch {
    return baseUrl
  }
}

/**
 * MigrationJob.status -> the status vocabulary the Task Center renders.
 * The four pipelines (cold, xcpng, virt-v2v, warm) agree on
 * pending|completed|failed|cancelled and each adds its own in-flight steps
 * (preflight, creating_vm, transferring, converting_disks, planning,
 * enabling_cbt, preparing_disks, full_copy, delta_sync, awaiting_cutover,
 * cutover, verify...). Anything non-terminal that is not still queued is
 * therefore reported as running rather than enumerated, so a step added by a
 * future pipeline can never fall through to a status the page cannot render.
 */
function migrationJobStatus(status: string): string {
  if (status === "completed") return "success"
  if (status === "failed" || status === "cancelled") return status
  // A queued job of a bulk migration (roadmap#53) has not started yet.
  if (status === "pending" || status === "queued") return "pending"

  return "running"
}

// GET /api/v1/orchestrator/jobs - List all jobs (rolling updates, DRS, external migrations, Site Recovery)
export async function GET(req: Request) {
  try {
    // Gates the "Task Center" page (menuData permissions: ['tasks.view']).
    const denied = await checkPermission(PERMISSIONS.TASKS_VIEW)
    if (denied) return denied

    const { searchParams } = new URL(req.url)
    const type = searchParams.get("type") // filter by type: rolling_update, drs, migration, etc.
    const status = searchParams.get("status") // filter by status: running, completed, failed, etc.
    const limit = searchParams.get("limit") || "50"

    // The orchestrator (rolling-updates, drs/migrations, replication/jobs,
    // replication/plans) is NOT tenant-aware: it returns fleet-wide rows with
    // a raw connection_id / source_cluster / target_cluster field, so all
    // scoping happens here.
    //
    // Connection perimeter for the LIST: provider sees the whole fleet
    // (unchanged); msp/iaas ownership uses the tenant union
    // (getTenantConnectionIds); iaas additionally narrows to the active vDC
    // view context (Task 12 class rule — same pattern as /api/v1/changes and
    // /api/v1/tasks/running). getSessionPrisma() was wrong here: it only
    // returns connections owned DIRECTLY by the tenant, which is empty for
    // iaas tenants (provider-pool connections via vDC binding) and
    // under-inclusive for the provider (excludes MSP-owned connections).
    //
    // The tenant is the one the principal carries (lib/tenant/iaasGuard),
    // never getCurrentTenantId() and its silent fallback to the provider.
    const caller = await resolveCallerInfraScope({ ignoreVdcContext: false })
    if (caller.ok === false) return caller.response
    const { infra, tenantId } = caller
    const vdcScope = maskingScope(infra)
    const tenantConnectionIds = await getTenantConnectionIds()
    const perimeterConnectionIds = vdcScope ? vdcScope.connectionIds : tenantConnectionIds

    // Build connection lookup maps: id → hostname, name → hostname. Uses the
    // global client (not tenant-scoped) restricted to the perimeter above,
    // since vDC-bound connections are provider-owned rows.
    const connections = perimeterConnectionIds.size > 0
      ? await globalPrisma.connection.findMany({
          where: { id: { in: Array.from(perimeterConnectionIds) } },
          select: { id: true, name: true, baseUrl: true },
        })
      : []
    const connById = new Map<string, string>()
    const connByName = new Map<string, string>()

    // An IaaS tenant is told the cluster by its name, never by the address of
    // the provider's API (roadmap#189).
    for (const c of connections) {
      const host = infra.kind === "iaas" ? c.name : extractHostname(c.baseUrl)
      connById.set(c.id, host)
      connByName.set(c.name, host)
    }

    /**
     * Resolve a connection identifier (id or name) to its server hostname.
     *
     * A reference matching neither is a connection that no longer exists: the
     * orchestrator keeps the raw cluster id in its own rows (a Site Recovery
     * plan's source_cluster_id is a plain string, not a foreign key to
     * Connection), so a plan whose clusters were deleted used to print bare
     * cuids in the Target and Detail columns. Say what it is instead, keeping
     * the id prefix so the row stays traceable. A surviving row always
     * resolves for a non-provider caller, since the deny-by-default filter
     * below drops anything referencing a connection outside its perimeter.
     */
    const resolve = (idOrName?: string | null): string => {
      if (!idOrName) return "unknown"

      return connById.get(idOrName) || connByName.get(idOrName) || `Deleted connection (${idOrName.slice(0, 8)})`
    }

    const jobs: any[] = []

    // Fetch rolling updates
    try {
      const rollingRes = await fetch(`${ORCHESTRATOR_URL}/api/v1/rolling-updates`, {
        headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
      })

      if (rollingRes.ok) {
        const rollingData = await rollingRes.json()
        
        // Handle null, undefined, or different response formats
        let rollingUpdates: any[] = []
        if (Array.isArray(rollingData)) {
          rollingUpdates = rollingData
        } else if (rollingData && Array.isArray(rollingData.data)) {
          rollingUpdates = rollingData.data
        } else if (rollingData && typeof rollingData === 'object') {
          // Maybe it's a single object or has updates in another field
          rollingUpdates = []
        }

        // Transform rolling updates to job format
        for (const ru of rollingUpdates) {
          // Map rolling update status to job status. cancelled is kept as
          // is: the page counts it as terminal and the Failed filter already
          // matches it, so the operator sees what actually happened.
          let jobStatus = ru.status
          if (ru.status === "completed") jobStatus = "success"

          // Calculate progress
          const progress = ru.total_nodes > 0 
            ? Math.round((ru.completed_nodes / ru.total_nodes) * 100) 
            : 0

          const ruTarget = resolve(ru.connection_id)

          jobs.push({
            id: ru.id,
            name: `Rolling Update - ${ruTarget}`,
            type: "rolling_update",
            status: jobStatus,
            progress,
            startedAt: ru.started_at,
            endedAt: ru.completed_at,
            createdAt: ru.created_at,
            // Neutral: the Task Center page localizes it (rollingUpdateDetail)
            detail: rollingUpdateNeutralDetail(ru),
            target: ruTarget,
            // Additional data for drill-down
            metadata: {
              connectionId: ru.connection_id,
              totalNodes: ru.total_nodes,
              completedNodes: ru.completed_nodes,
              currentNode: ru.current_node,
              // Node waiting for the operator when the run is paused for a
              // manual approval; drives the Approve action.
              pendingApproval: ru.pending_approval || null,
              nodeStatuses: ru.node_statuses,
              error: ru.error,
            }
          })
        }
      }
    } catch (e) {
      if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
        console.error("Failed to fetch rolling updates:", e)
      }
    }

    // Fetch DRS migrations: the 50 latest, plus every one still in flight
    // (roadmap#287). The evacuation of a node in maintenance writes one
    // migration per guest, so 50 newer rows pushed an older migration that
    // was still running out of the list. The active ones are the
    // orchestrator's in-memory set, reloaded from its database on restart.
    try {
      const drsHeaders = await orchestratorHeaders({ "Content-Type": "application/json" })
      const [drsRes, drsActiveRes] = await Promise.all([
        fetch(`${ORCHESTRATOR_URL}/api/v1/drs/migrations?limit=50`, { headers: drsHeaders }),
        fetch(`${ORCHESTRATOR_URL}/api/v1/drs/migrations/active`, { headers: drsHeaders }).catch(() => null),
      ])

      if (drsRes.ok) {
        const asList = (body: any): any[] => (Array.isArray(body) ? body : (body?.data || []))
        const recent = asList(await drsRes.json())
        const inFlightRows = drsActiveRes?.ok ? asList(await drsActiveRes.json().catch(() => [])) : []
        const migrations: any[] = dedupeById(recent, inFlightRows)

        // Real progress for the migrations still in flight (#818).
        //
        // The list endpoint carries no progress field, so this route used to
        // publish a constant 50% for every running row. A migration whose
        // orchestrator-side monitor goroutine died therefore stayed "In
        // progress, 50%" for good, which is what the reporter saw. The
        // per-migration progress endpoint has the real percentage, read from
        // the PVE task, and asking it also gives the orchestrator its chance
        // to self-heal a row whose task has in fact finished.
        //
        // Only running rows the caller will actually be shown are asked (the
        // connection maps are already restricted to its perimeter), never more than
        // MAX_DRS_PROGRESS_LOOKUPS of them. A lookup that fails leaves the
        // progress unknown rather than inventing one.
        const drsProgress = new Map<string, number>()
        const inFlight = migrations
          .filter((m: any) => m?.id && m.status === "running"
            && (connById.has(m.connection_id) || connByName.has(m.connection_id)))
          .slice(0, MAX_DRS_PROGRESS_LOOKUPS)

        await Promise.all(inFlight.map(async (m: any) => {
          try {
            const progRes = await fetch(`${ORCHESTRATOR_URL}/api/v1/drs/migrations/${encodeURIComponent(String(m.id))}/progress`, {
              headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
            })
            if (!progRes.ok) return

            const prog = await progRes.json()
            if (typeof prog?.progress === "number" && Number.isFinite(prog.progress)) {
              drsProgress.set(m.id, Math.max(0, Math.min(100, Math.round(prog.progress))))
            }
          } catch {
            // Leave the row without a progress value.
          }
        }))

        for (let i = 0; i < migrations.length; i++) {
          const m = migrations[i]
          let jobStatus = m.status
          if (m.status === "completed") jobStatus = "success"

          const drsTarget = resolve(m.connection_id)
          const vmLabel = m.vm_name || (m.vmid ? `VM ${m.vmid}` : `Migration #${i + 1}`)

          jobs.push({
            id: m.id || `drs-${m.connection_id || 'unknown'}-${m.vmid || i}-${m.started_at || i}`,
            name: `DRS Migration - ${vmLabel}`,
            type: "drs",
            status: jobStatus,
            progress: jobStatus === "success" ? 100 : (drsProgress.get(m.id) ?? 0),
            startedAt: m.started_at,
            endedAt: m.completed_at,
            createdAt: m.started_at,
            detail: `${vmLabel}: ${m.source_node || '?'} → ${m.target_node || '?'}`,
            target: drsTarget,
            metadata: {
              connectionId: m.connection_id,
              vmid: m.vmid,
              vmName: m.vm_name,
              sourceNode: m.source_node,
              targetNode: m.target_node,
              taskId: m.task_id,
              // #926: the reason the orchestrator read from the PVE task log,
              // when it is new enough to store one; the bare error otherwise.
              error: m.failure_reason || m.error,
            },
          })
        }
      }
    } catch (e) {
      if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
        console.error("Failed to fetch DRS migrations:", e)
      }
    }

    // Fetch host drains (#248): one row for the drain, one per guest. The
    // orchestrator keeps them fleet-wide.
    try {
      const drainRes = await fetch(`${ORCHESTRATOR_URL}/api/v1/host-drains?limit=50`, {
        headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
      })

      if (drainRes.ok) {
        const drainData = await drainRes.json()
        const drains: any[] = Array.isArray(drainData) ? drainData : (drainData?.data || [])
        // A drain lists every guest of the node: only on clusters the caller
        // owns, never on one a vDC merely shares (the perimeter filter below
        // would keep those, and other tenants' guest names with them).
        const owned = drains.filter(d => d?.connection_id && canMigrateConnections(infra, d.connection_id))
        jobs.push(...hostDrainJobRows(await filterViewableDrains(owned), resolve))
      }
    } catch (e) {
      if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
        console.error("Failed to fetch host drains:", e)
      }
    }

    // Fetch external hypervisor -> Proxmox migrations (cold, virt-v2v, warm).
    // These rows live in OUR database, not the orchestrator, which is why the
    // Task Center never listed a single one (#767): the page offered a
    // "Migration" type filter that no source could ever emit, so an operator
    // who started a VMware/XCP-ng/Hyper-V/Nutanix migration found an empty
    // page and no way to cancel it.
    //
    // Perimeter: targetConnectionId only, i.e. the exact rule the shared-task
    // footer already applies to these same rows (jobPassesSharedTaskScope).
    // The source is an external hypervisor connection that a vDC tenant never
    // owns, so also requiring it inside the perimeter would hide every
    // migration from iaas tenants. Provider keeps the fleet view.
    try {
      // An IaaS tenant shares the target cluster with other customers and
      // the provider: it lists the migrations of its own tenant only
      // (roadmap#189), never every migration landing on that cluster.
      const inPerimeterTarget = { targetConnectionId: { in: Array.from(perimeterConnectionIds) } }
      let migrationWhere = {}
      if (infra.kind === "iaas") migrationWhere = { tenantId, ...inPerimeterTarget }
      else if (infra.kind === "msp") migrationWhere = inPerimeterTarget
      // The 50 latest, plus every run that has not ended (roadmap#287): a
      // bulk migration queues one job per guest, so a long run started
      // earlier must not drop out of the list behind them.
      const [recentMigrationJobs, unfinishedMigrationJobs] = await Promise.all([
        globalPrisma.migrationJob.findMany({
          where: migrationWhere,
          omit: { logs: true },
          orderBy: { createdAt: "desc" },
          take: 50,
        }),
        globalPrisma.migrationJob.findMany({
          where: { ...migrationWhere, status: { notIn: [...TERMINAL_STATUSES] } },
          omit: { logs: true },
          orderBy: { createdAt: "desc" },
          // A bound, not a page: no fleet has this many runs in flight.
          take: MAX_UNFINISHED_MIGRATION_JOBS,
        }),
      ])
      const migrationJobs = dedupeById(recentMigrationJobs, unfinishedMigrationJobs)

      for (const mj of migrationJobs) {
        const migTarget = resolve(mj.targetConnectionId)
        const vmLabel = mj.sourceVmName || mj.sourceVmId
        const srcLabel = sourceTypeLabel((mj.config as any)?.sourceType)
        const route = `${srcLabel} → ${mj.targetNode}${mj.targetVmid ? ` (VMID ${mj.targetVmid})` : ""}`
        // On a finished job every pipeline sets currentStep to the status word
        // itself, so appending it would just repeat the status chip. Only an
        // in-flight step ("disk 1/2", "delta_sync"...) carries information.
        const isTerminal = (TERMINAL_STATUSES as readonly string[]).includes(mj.status)

        jobs.push({
          id: mj.id,
          name: `Migration - ${vmLabel}`,
          type: "migration",
          status: migrationJobStatus(mj.status),
          progress: mj.progress ?? 0,
          startedAt: mj.startedAt ?? mj.createdAt,
          endedAt: mj.completedAt ?? undefined,
          createdAt: mj.createdAt,
          detail: mj.currentStep && !isTerminal ? `${route} • ${mj.currentStep}` : route,
          target: migTarget,
          metadata: {
            connectionId: mj.targetConnectionId,
            // What reopens the dialog the run was started from: its source
            // host, and its batch for a bulk migration (migrationJobOpen).
            sourceConnectionId: mj.sourceConnectionId,
            batchId: mj.batchId ?? null,
            sourceVmName: mj.sourceVmName,
            sourceHost: mj.sourceHost,
            targetNode: mj.targetNode,
            targetVmid: mj.targetVmid,
            currentStep: mj.currentStep,
            // The page shows "route • step" with the step translated
            // (migrationStepText); a warm run's cancel offers to remove its copy.
            route,
            migrationStatus: mj.status,
            migrationType: (mj.config as any)?.migrationType ?? null,
            cutoverMode: (mj.config as any)?.cutoverMode ?? null,
            projectedDowntimeSec: mj.projectedDowntimeSec ?? null,
            totalDisks: mj.totalDisks,
            currentDisk: mj.currentDisk,
            transferSpeed: mj.transferSpeed,
            error: mj.error,
            // Drives the Cancel button in the detail dialog: the cancel route
            // rejects a terminal job with a 400, so don't offer it.
            cancellable: !isTerminal,
          },
        })
      }
    } catch (e) {
      console.error("Failed to fetch migration jobs:", e)
    }

    // Fetch Site Recovery replication jobs
    try {
      const replRes = await fetch(`${ORCHESTRATOR_URL}/api/v1/replication/jobs`, {
        headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
      })

      if (replRes.ok) {
        const replData = await replRes.json()
        const replJobs: any[] = Array.isArray(replData) ? replData : (replData?.data || [])

        for (const rj of replJobs) {
          // Map replication status → unified job status (paused and pending stay as-is)
          const jobStatus = replicationJobStatus(rj.status)

          const vmLabel = (rj.vm_names || []).length > 0
            ? rj.vm_names.slice(0, 3).join(", ") + (rj.vm_names.length > 3 ? ` +${rj.vm_names.length - 3}` : "")
            : `${(rj.vm_ids || []).length} VM(s)`

          const replSource = resolve(rj.source_cluster)
          const replTarget = resolve(rj.target_cluster)

          jobs.push({
            id: rj.id,
            name: `Replication - ${vmLabel}`,
            type: "replication",
            status: jobStatus,
            progress: rj.progress_percent ?? (jobStatus === "success" ? 100 : 0),
            startedAt: rj.last_sync || rj.created_at,
            endedAt: rj.status === "synced" ? rj.last_sync : undefined,
            createdAt: rj.created_at,
            detail: `${replSource} → ${replTarget}${rj.schedule ? ` (${rj.schedule})` : ""}`,
            target: replSource,
            metadata: {
              sourceCluster: rj.source_cluster,
              targetCluster: rj.target_cluster,
              vmIds: rj.vm_ids,
              vmNames: rj.vm_names,
              schedule: rj.schedule,
              rpoTarget: rj.rpo_target,
              lastSync: rj.last_sync,
              nextSync: rj.next_sync,
              error: rj.error_message,
            },
          })
        }
      }
    } catch (e) {
      if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
        console.error("Failed to fetch replication jobs:", e)
      }
    }

    // Fetch Site Recovery plan executions (failover/failback/test)
    try {
      const plansRes = await fetch(`${ORCHESTRATOR_URL}/api/v1/replication/plans`, {
        headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
      })

      if (plansRes.ok) {
        const plansData = await plansRes.json()
        const plans: any[] = Array.isArray(plansData) ? plansData : (plansData?.data || [])

        // Fetch history for plans that have been executed
        for (const plan of plans) {
          if (!plan.last_failover && !plan.last_test) continue
          try {
            const histRes = await fetch(`${ORCHESTRATOR_URL}/api/v1/replication/plans/${encodeURIComponent(String(plan.id))}/history`, {
              headers: await orchestratorHeaders({ "Content-Type": "application/json" }),
            })
            if (!histRes.ok) continue
            const histData = await histRes.json()
            const executions: any[] = Array.isArray(histData) ? histData : (histData?.data || [])

            for (const exec of executions) {
              let jobStatus = exec.status
              if (exec.status === "completed") jobStatus = "success"
              // cancelled stays cancelled: an execution an operator stopped is
              // not a failure, and since #974 it is an outcome they can cause
              // from the task row, so the chip has to say so.

              const typeLabel = exec.type === "failover" ? "Failover" : exec.type === "failback" ? "Failback" : "Test Failover"
              // An execution scoped to one guest names it (ui#943).
              const scopedGuest = exec.scope_vmid
                ? (exec.vm_results || []).find((vm: any) => vm.vm_id === exec.scope_vmid)?.vm_name || `VM ${exec.scope_vmid}`
                : null

              const planSource = resolve(plan.source_cluster)
              const planTarget = resolve(plan.target_cluster)

              jobs.push({
                id: exec.id,
                name: scopedGuest ? `${typeLabel} - ${plan.name} (${scopedGuest})` : `${typeLabel} - ${plan.name}`,
                // A failover, a failback or a test failover is Site Recovery,
                // not maintenance: the old "maintenance" type made the Type
                // column lie about what the operator had run.
                type: "site_recovery",
                status: jobStatus,
                progress: jobStatus === "success" ? 100 : jobStatus === "running" ? 50 : 0,
                startedAt: exec.started_at,
                endedAt: exec.completed_at,
                createdAt: exec.started_at,
                detail: `${planSource} → ${planTarget} (${(exec.vm_results || []).length} VMs)`,
                target: planSource,
                metadata: {
                  planId: plan.id,
                  planName: plan.name,
                  executionType: exec.type,
                  sourceCluster: plan.source_cluster,
                  targetCluster: plan.target_cluster,
                  vmResults: exec.vm_results,
                },
              })
            }
          } catch {
            // Skip plan if history fetch fails
          }
        }
      }
    } catch (e) {
      if ((e as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
        console.error("Failed to fetch recovery executions:", e)
      }
    }

    // Filter all jobs by tenant connections. Provider keeps the unfiltered
    // fleet view; every non-provider caller is deny-by-default: a job whose
    // metadata carries NONE of connectionId/sourceCluster/targetCluster is
    // EXCLUDED (never "no key = pass"), and a job is kept only if EVERY
    // connection ref it carries resolves (by id or by name) inside the
    // perimeter built above — a multi-cluster job (replication, failover,
    // cross-cluster migration) with one endpoint outside the perimeter would
    // otherwise leak the foreign cluster's name and per-VM results.
    const tenantConnIds = new Set(connections.map((c: any) => c.id))
    type Job = (typeof jobs)[number]
    const jobConnectionRefs = (j: Job): string[] =>
      [j.metadata?.connectionId, j.metadata?.sourceCluster, j.metadata?.targetCluster].filter(Boolean)
    const inPerimeter = (ref: string) => tenantConnIds.has(ref) || connByName.has(ref)

    // An IaaS tenant rents a vDC slice of shared provider clusters: rolling
    // updates, DRS moves (other customers' guests among them), Site Recovery
    // replications and failovers are the provider's operations on the whole
    // cluster, so it keeps its own migrations only (roadmap#189).
    const inTenant = (j: Job): boolean => {
      if (infra.kind === "provider") return true
      if (infra.kind === "iaas" && j.type !== "migration") return false
      const refs = jobConnectionRefs(j)
      if (refs.length === 0) return false
      return refs.every(inPerimeter)
    }

    // Then the caller's own grants: tasks.view on one cluster does not list
    // the operations of the others.
    const rbacScope = await getCurrentRbacInfraScope(PERMISSIONS.TASKS_VIEW)
    const idByName = new Map(connections.map(c => [c.name, c.id] as const))
    const idOf = (ref: string): string => (tenantConnIds.has(ref) ? ref : idByName.get(ref) ?? ref)
    const tenantJobs = jobs.filter(j => inTenant(j) && isJobInRbacScope(j, rbacScope, idOf))

    // Apply filters
    let filtered = tenantJobs

    if (type && type !== "all") {
      filtered = filtered.filter(j => j.type === type)
    }

    if (status && status !== "all") {
      filtered = filtered.filter(j => j.status === status)
    }

    // Sort by most recent first
    filtered.sort((a, b) => {
      const dateA = new Date(a.startedAt || a.createdAt || 0).getTime()
      const dateB = new Date(b.startedAt || b.createdAt || 0).getTime()
      return dateB - dateA
    })

    // The limit caps the history only (roadmap#287): a task still in
    // progress is always listed, first, however many rows are newer.
    filtered = capJobHistory(filtered, Number.parseInt(limit, 10))

    // Calculate stats from tenant-filtered jobs
    const stats = {
      total: tenantJobs.length,
      running: tenantJobs.filter(j => j.status === "running").length,
      pending: tenantJobs.filter(j => j.status === "pending" || j.status === "queued").length,
      success: tenantJobs.filter(j => j.status === "success" || j.status === "completed").length,
      failed: tenantJobs.filter(j => j.status === "failed" || j.status === "cancelled").length,
      paused: tenantJobs.filter(j => j.status === "paused").length,
    }

    return NextResponse.json({ 
      data: filtered,
      stats,
    })
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error("Error getting jobs:", error)
    }
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}
