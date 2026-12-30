import type { WorkerLayout } from '@/lib/k8s/provisionOrchestrator'
import { requireProvisionTarget } from '@/lib/k8s/provisionAccess'

/** A VM a rebuild onto new nodes destroys and creates again. */
export interface RebuildNode { name: string; vmid: number; role: 'server' | 'agent' }

/** The VMs of a deployed cluster, servers first, as its run's layout lists them. */
export function rebuildNodes(layout: WorkerLayout | null | undefined): RebuildNode[] {
  if (!layout) return []
  return [
    ...(layout.controlPlane ?? []).map(n => ({ name: n.name, vmid: n.vmid, role: 'server' as const })),
    ...(layout.workers ?? []).map(n => ({ name: n.name, vmid: n.vmid, role: 'agent' as const })),
  ]
}

/**
 * Why the caller may not rebuild a cluster on its Proxmox connection, or null:
 * a rebuild destroys the cluster's VMs and creates them again, so it takes
 * both the right to create and the right to delete VMs there.
 */
export async function rebuildDenied(tenantId: string, connectionId: string | undefined): Promise<Response | null> {
  if (!connectionId) return Response.json({ error: 'connection_not_found' }, { status: 404 })
  return (await requireProvisionTarget(tenantId, connectionId, 'create')) ?? (await requireProvisionTarget(tenantId, connectionId, 'delete'))
}
