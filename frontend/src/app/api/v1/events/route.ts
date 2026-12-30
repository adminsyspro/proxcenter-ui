import { NextResponse } from 'next/server'

import { getConnectionById } from '@/lib/connections/getConnection'
import { getSessionPrisma } from "@/lib/tenant"
import { prisma as globalPrisma } from "@/lib/db/prisma"
import { checkPermission, PERMISSIONS, getCurrentRbacInfraScope } from '@/lib/rbac'
import { filterCandidateConnections, isFlatRecordVisible } from '@/lib/rbac/infraScope'
import { getTenantInfrastructureScope, inventoryConnectionPlan, maskingScope } from '@/lib/tenant/infraScope'
import { getVdcVmidsByConnection } from "@/lib/alerts/vdcVmids"
import { scopeConnectionTasks } from "@/lib/tasks/scopeTasks"
import { logFeedEvent, readClusterLogs, readConnectionTasks, readGuestNames, taskFeedEvent } from "@/lib/events/feed"
import { limitKeepingInProgress } from "@/lib/tasks/jobListCap"
import { findTaskInitiators } from "@/lib/audit/taskInitiators"
import { hostNamesOfScope, redactHostNamesIn } from '@/lib/vdc/hostNames'
import { loadGuestEnds } from '@/lib/tasks/guestEnds'
import { getPrincipal } from "@/lib/auth/principal"

export const runtime = 'nodejs'

export async function GET(req: Request) {
  try {
    const sessionPrisma = await getSessionPrisma()
    // connection.view baseline — tenants get a scoped feed filtered by their
    // vDC's nodes below. Super admins (no scope) see everything.
    const permError = await checkPermission(PERMISSIONS.CONNECTION_VIEW)
    if (permError) return permError

    const { getCurrentTenantId } = await import('@/lib/tenant')
    const tenantId = await getCurrentTenantId()

    // Resolve infrastructure scope: provider sees all connections, msp sees
    // tenant-owned, iaas is restricted to vDC-referenced connection ids.
    const infra = await getTenantInfrastructureScope(tenantId)
    const plan = inventoryConnectionPlan(infra)
    const vdcScope = maskingScope(infra)

    // Pool-level scope (shared-node MSP clusters need this on top of the
    // node filter, which collapses to a no-op when every vDC owns every
    // node).
    const vdcVmids = vdcScope ? await getVdcVmidsByConnection(tenantId) : null

    // Caller's RBAC infra scope (issue #525): null = unrestricted. Connections
    // the user holds no grant on are not even queried; tasks and logs are then
    // gated per node. A guest-derived (tag / pool) scope keeps the tenant-level
    // perimeter here, only the per-guest filter could narrow it.
    const rbacScope = await getCurrentRbacInfraScope(PERMISSIONS.CONNECTION_VIEW)

    const { searchParams } = new URL(req.url)
    const limit = Math.min(Number.parseInt(searchParams.get('limit') || '100'), 500)
    const source = searchParams.get('source') || 'all' // 'tasks', 'logs', 'all'

    // Choose the connection client based on tenant kind: provider + iaas use
    // global (see all / filtered-by-id); msp uses the session client
    // (tenant-owned connections only).
    const connPrisma = plan.pveClient === 'global' ? globalPrisma : sessionPrisma
    const connWhere: any = { type: 'pve' }
    if (plan.pveConnectionIds) connWhere.id = { in: plan.pveConnectionIds }
    const connections = filterCandidateConnections(
      await connPrisma.connection.findMany({ where: connWhere }),
      rbacScope,
    )
    
    if (connections.length === 0) {
      return NextResponse.json({ data: [] })
    }

    const allEvents: any[] = []

    // Pour chaque connexion, récupérer les tâches et logs
    await Promise.all(
      connections.map(async (conn) => {
        try {
          const connection = await getConnectionById(conn.id, (conn as any).tenantId)

          // Récupérer les tâches
          if (source === 'all' || source === 'tasks') {
            let tasks = await readConnectionTasks(connection, conn.name)
            const vmNameMap = await readGuestNames(connection)

            // Tenant vDC nodes and pools, then the caller's RBAC infra scope.
            tasks = scopeConnectionTasks(tasks, {
              connId: conn.id,
              allowedNodes: vdcScope?.nodesByConnection.get(conn.id),
              guestEnds: vdcScope ? await loadGuestEnds(connection, conn.id) : null,
              allowedVmids: vdcVmids ? vdcVmids.get(conn.id) ?? new Set<string>() : undefined,
              rbacScope,
            })

            // Traiter les tâches - trier par date décroissante d'abord
            tasks.sort((a, b) => (b.starttime || 0) - (a.starttime || 0))
            // A task still running is kept however many tasks are newer
            // (roadmap#287): a node maintenance writes one task per guest,
            // which pushed a long migration out of the task bar.
            const limitedTasks = limitKeepingInProgress(tasks, limit, t => !t.endtime)

            for (const task of limitedTasks) {
              allEvents.push({
                // Dedup key: the UPID embeds node, pid, pstart and start
                // time, so it uniquely identifies the physical task even
                // when several connections point at the same cluster.
                dedupKey: `task:${task.upid}`,
                ...taskFeedEvent(task, conn, vmNameMap),
              })
            }
          }

          // Récupérer les logs (provider-only — they are cluster syslog
          // entries with no vmid scope, leaking them into vDC tenants
          // would surface neighbour activity).
          if ((source === 'all' || source === 'logs') && !vdcScope) {
            let logs = await readClusterLogs(connection, limit)

            // No vDC node filter here: this branch only runs without a vDC scope.
            if (rbacScope) {
              logs = logs.filter(l => isFlatRecordVisible(rbacScope, { connId: conn.id, node: l.node }))
            }

            for (const log of logs) {
              allEvents.push({
                // Dedup key must be connection-independent (two connections
                // to one cluster must collapse) but `uid` alone is only a
                // per-cluster sequence number, so node + uid + time is
                // combined to avoid merging log lines from distinct
                // clusters that happen to share a uid.
                dedupKey: `log:${log.node}:${log.uid}:${log.time}`,
                ...logFeedEvent(log, conn),
              })
            }
          }
        } catch (e) {
          console.error(`Connection error ${conn.name}:`, e)
        }
      })
    )

    // Trier par date décroissante. connectionId + id break ties so the
    // order, and therefore which connection a shared cluster's event is
    // attributed to after dedup below, is deterministic instead of
    // depending on Promise.all completion order.
    allEvents.sort((a, b) =>
      new Date(b.ts).getTime() - new Date(a.ts).getTime() ||
      String(a.connectionId).localeCompare(String(b.connectionId)) ||
      String(a.id).localeCompare(String(b.id))
    )

    // Deduplicate: several connections may point at the same physical
    // cluster (legitimate MSP setup), so /cluster/tasks and /cluster/log
    // return the same events once per connection. Keep the first
    // occurrence (deterministic thanks to the sort above); attributing a
    // shared cluster's event to one connection is unavoidable without
    // cluster-identity detection, but it is at least stable.
    const seen = new Set<string>()
    const dedupedEvents = allEvents.filter(e => {
      if (seen.has(e.dedupKey)) return false
      seen.add(e.dedupKey)

      return true
    })

    // Limiter le nombre de résultats (dedupKey is internal, strip it)
    // Same rule across connections: the running tasks are never cut.
    const limitedEvents = limitKeepingInProgress(dedupedEvents, limit, e => e.source === 'proxmox-task' && !e.endTs)
      .map(({ dedupKey, ...event }) => event)

    // Attach the ProxCenter user behind each task (roadmap#41). `user` stays
    // the technical PVE identity; `initiatedBy` is added next to it. A tenant
    // only reads its own journal, the provider reads every tenant's.
    const taskEvents = limitedEvents.filter(e => e.category === 'task')
    if (taskEvents.length > 0) {
      try {
        const oldest = Math.min(...taskEvents.map(e => new Date(e.ts).getTime()))
        // The feed only needs connection.view, the identity of other users is
        // audit data: without admin.audit a caller sees its own actions only.
        const readsJournal = !(await checkPermission(PERMISSIONS.ADMIN_AUDIT))
        const self = readsJournal ? null : (await getPrincipal()).principal
        const onlyFor = readsJournal ? undefined : { userId: self?.userId, apiTokenId: self?.tokenId }
        const initiators = await findTaskInitiators(
          taskEvents.map(e => e.id),
          { tenantId: infra.kind === 'provider' ? null : tenantId, since: new Date(oldest - 60_000), onlyFor },
        )
        for (const event of taskEvents) {
          const initiator = initiators.get(event.id)
          if (initiator) event.initiatedBy = initiator
        }
      } catch (e) {
        // Attribution is a bonus on top of the PVE feed, never a reason to fail it.
        console.error('Events attribution error:', e)
      }
    }

    // A vDC tenant reads no host name in what Proxmox wrote about a task.
    const hostNames = hostNamesOfScope(infra)

    return NextResponse.json({
      data: limitedEvents.map(event => redactHostNamesIn(event, ['status', 'message'], hostNames)),
      meta: {
        total: dedupedEvents.length,
        returned: limitedEvents.length,
        connections: connections.length
      }
    })
  } catch (error: any) {
    console.error('API events error:', error)
    
return NextResponse.json(
      { error: error?.message || 'Server error' },
      { status: 500 }
    )
  }
}
