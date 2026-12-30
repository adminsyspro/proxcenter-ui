// src/lib/tasks/jobVisibility.ts
//
// The rows of the Task Center (/api/v1/orchestrator/jobs) a caller's own
// grants reach, once the tenant perimeter is applied:
// - a rolling update, a replication and a Site Recovery run concern whole
//   clusters: tasks.view on every one they name;
// - a DRS move and an external migration concern one guest: tasks.view on its
//   cluster, on one of its nodes or on the guest;
// - a host drain is judged on its node by filterViewableDrains, not here.

import { isFlatRecordVisible, type RbacInfraScope } from '@/lib/rbac/infraScope'

import { HOST_DRAIN_JOB_TYPE } from './hostDrainRows'

interface JobRow {
  type: string
  metadata?: {
    connectionId?: string
    sourceCluster?: string
    targetCluster?: string
    sourceNode?: string
    targetNode?: string
    vmid?: number | string
    targetVmid?: number | string | null
  }
}

/** `idOf` turns a cluster reference (an id, or a name in older rows) into the connection id. */
export function isJobInRbacScope(job: JobRow, scope: RbacInfraScope | null, idOf: (ref: string) => string): boolean {
  if (scope === null || job.type === HOST_DRAIN_JOB_TYPE) return true
  const m = job.metadata ?? {}

  if (job.type === 'drs' || job.type === 'migration') {
    if (!m.connectionId) return false
    const connId = idOf(m.connectionId)
    const vmid = m.vmid ?? m.targetVmid
    const nodes = [m.sourceNode, m.targetNode].filter(Boolean)
    // The source node of an external migration is not one of Proxmox VE.
    return (nodes.length > 0 ? nodes : [undefined]).some(node => isFlatRecordVisible(scope, { connId, node, vmid }))
  }

  const refs = [m.connectionId, m.sourceCluster, m.targetCluster].filter((r): r is string => !!r)
  return refs.length > 0 && refs.every(r => scope.fullConnections.has(idOf(r)))
}
