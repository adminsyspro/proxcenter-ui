// Whether the VMIDs a deployment or a worker change is about to create are
// still free in the Proxmox cluster. A shared cluster has other users: a VMID
// proposed when a dialog opened may be taken before the operator launches,
// and OpenTofu would then fail half way on a VM that is not its own.

import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'

/**
 * The VMIDs among `vmids` that a guest of the cluster (VM or container)
 * already holds, from one read of the cluster resources. null when Proxmox
 * cannot be read: the caller goes on rather than refuse on a guess.
 */
export async function takenVmids(connectionId: string, vmids: number[]): Promise<number[] | null> {
  if (vmids.length === 0) return []
  try {
    const conn = await getConnectionById(connectionId)
    const guests = (await pveFetch<{ vmid?: number }[]>(conn, '/cluster/resources?type=vm')) ?? []
    const held = new Set(guests.map(g => Number(g.vmid)))
    return vmids.filter(v => held.has(v))
  } catch {
    return null
  }
}
