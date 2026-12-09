import { NextResponse } from 'next/server'

import { pveFetch } from '@/lib/proxmox/client'
import { getConnectionById } from '@/lib/connections/getConnection'
import { getSessionPrisma } from "@/lib/tenant"
import { prisma as globalPrisma } from "@/lib/db/prisma"
import { checkPermission, PERMISSIONS, getCurrentRbacInfraScope } from '@/lib/rbac'
import { filterCandidateConnections, isFlatRecordVisible } from '@/lib/rbac/infraScope'
import { getTenantInfrastructureScope, inventoryConnectionPlan, maskingScope } from '@/lib/tenant/infraScope'
import { getVdcVmidsByConnection } from "@/lib/alerts/vdcVmids"
import { scopeConnectionTasks } from "@/lib/tasks/scopeTasks"
import { formatTaskDuration } from "@/lib/tasks/archive"
import { limitKeepingInProgress } from "@/lib/tasks/jobListCap"
import { findTaskInitiators } from "@/lib/audit/taskInitiators"
import { hostNamesOfScope, redactHostNamesIn } from '@/lib/vdc/hostNames'
import { getPrincipal } from "@/lib/auth/principal"

export const runtime = 'nodejs'

type ProxmoxTask = {
  upid: string
  node: string
  pid: number
  pstart: number
  starttime: number
  endtime?: number
  type: string
  id?: string
  user: string
  status?: string
}

type ProxmoxClusterLog = {
  uid: number
  time: number
  msg: string
  node: string
  pri: number
  tag: string
  pid?: number
  user?: string
}

function getTaskLevel(status?: string): 'info' | 'warning' | 'error' {
  if (!status) return 'info' // En cours
  if (status === 'OK') return 'info'
  if (status.includes('WARNINGS')) return 'warning'
  
return 'error'
}

function getLogLevel(pri: number): 'info' | 'warning' | 'error' {
  // Syslog priority: 0=emerg, 1=alert, 2=crit, 3=err, 4=warning, 5=notice, 6=info, 7=debug
  if (pri <= 3) return 'error'
  if (pri <= 4) return 'warning'
  
return 'info'
}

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
            let tasks: ProxmoxTask[] = []
            
            // Essayer d'abord /cluster/tasks (pour les clusters)
            try {
              const clusterTasks = await pveFetch<ProxmoxTask[]>(
                connection,
                `/cluster/tasks`
              )

              if (Array.isArray(clusterTasks)) {
                tasks = clusterTasks
              }
            } catch (clusterErr) {
              // Si /cluster/tasks échoue, essayer par node (pour standalone)
              try {
                const nodes = await pveFetch<{ node: string }[]>(connection, '/nodes')

                if (Array.isArray(nodes)) {
                  for (const nodeInfo of nodes) {
                    try {
                      const nodeTasks = await pveFetch<ProxmoxTask[]>(
                        connection,
                        `/nodes/${encodeURIComponent(nodeInfo.node)}/tasks`
                      )

                      if (Array.isArray(nodeTasks)) {
                        tasks.push(...nodeTasks)
                      }
                    } catch {}
                  }
                }
              } catch (nodeErr) {
                console.error(`nodes/tasks error for ${conn.name}:`, nodeErr)
              }
            }

            // Build VMID → name lookup from cluster resources
            const vmNameMap: Record<string, string> = {}
            try {
              const resources = await pveFetch<any[]>(connection, '/cluster/resources?type=vm')
              if (Array.isArray(resources)) {
                for (const r of resources) {
                  if (r.vmid != null && r.name) {
                    vmNameMap[String(r.vmid)] = r.name
                  }
                }
              }
            } catch {}

            // Tenant vDC nodes and pools, then the caller's RBAC infra scope.
            tasks = scopeConnectionTasks(tasks, {
              connId: conn.id,
              allowedNodes: vdcScope?.nodesByConnection.get(conn.id),
              allowedVmids: vdcVmids?.get(conn.id),
              rbacScope,
            })

            // Traiter les tâches - trier par date décroissante d'abord
            tasks.sort((a, b) => (b.starttime || 0) - (a.starttime || 0))
            // A task still running is kept however many tasks are newer
            // (roadmap#287): a node maintenance writes one task per guest,
            // which pushed a long migration out of the task bar.
            const limitedTasks = limitKeepingInProgress(tasks, limit, t => !t.endtime)

            for (const task of limitedTasks) {
              const duration = task.endtime
                ? task.endtime - task.starttime
                : Math.floor(Date.now() / 1000) - task.starttime

              const vmName = task.id ? vmNameMap[task.id] || null : null

              allEvents.push({
                // Dedup key: the UPID embeds node, pid, pstart and start
                // time, so it uniquely identifies the physical task even
                // when several connections point at the same cluster.
                dedupKey: `task:${task.upid}`,
                id: task.upid,
                ts: new Date(task.starttime * 1000).toISOString(),
                endTs: task.endtime ? new Date(task.endtime * 1000).toISOString() : null,
                level: getTaskLevel(task.status),
                category: 'task',
                type: task.type,
                typeLabel: task.type,
                entity: task.id || task.node,
                entityName: vmName,
                node: task.node,
                user: task.user,
                status: task.status || 'running',
                duration: formatTaskDuration(duration),
                durationSec: duration,
                message: `${task.type}${task.id ? ` (${vmName || task.id})` : ''} - ${task.status || 'running'}`,
                connectionId: conn.id,
                connectionName: conn.name,
                source: 'proxmox-task'
              })
            }
          }

          // Récupérer les logs (provider-only — they are cluster syslog
          // entries with no vmid scope, leaking them into vDC tenants
          // would surface neighbour activity).
          if ((source === 'all' || source === 'logs') && !vdcScope) {
            let logs: ProxmoxClusterLog[] = []
            
            // Essayer d'abord /cluster/log (pour les clusters)
            try {
              const clusterLogs = await pveFetch<ProxmoxClusterLog[]>(
                connection,
                `/cluster/log?max=${Math.min(limit, 200)}`
              )

              if (Array.isArray(clusterLogs)) {
                logs = clusterLogs
              }
            } catch {
              // Pour les standalone, pas de logs cluster disponibles
              // On pourrait ajouter /nodes/{node}/syslog mais c'est très verbeux
            }

            // Same tenant scope filter for cluster logs.
            const allowedNodesLogs = vdcScope?.nodesByConnection.get(conn.id)
            if (allowedNodesLogs) {
              logs = logs.filter(l => !l.node || allowedNodesLogs.has(l.node))
            }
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
                id: `${conn.id}-log-${log.uid}`,
                ts: new Date(log.time * 1000).toISOString(),
                level: getLogLevel(log.pri),
                category: 'log',
                type: log.tag,
                typeLabel: log.tag,
                entity: log.node,
                node: log.node,
                user: log.user || 'system',
                status: null,
                message: log.msg,
                connectionId: conn.id,
                connectionName: conn.name,
                source: 'proxmox-log'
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
