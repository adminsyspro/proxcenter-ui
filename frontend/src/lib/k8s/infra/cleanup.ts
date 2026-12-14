// What a cluster's bricks leave in Proxmox when the cluster goes: the CSI
// identity, and the volumes the driver made (they belong to VMID 9999 and
// survive the destruction of the node VMs, checked at the lab on 03/12).
// Nothing here stops the deletion: what could not be removed is listed with
// the command that removes it.
import { getConnectionById, type PveConn } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { detectInfra, type CsiVolume } from './detect'
import { csiIdentityCommands, removeCsiIdentity } from './pveIdentity'
import { getBricks, getCsiIdentity, type CsiIdentity } from './repo'
import { inOrder } from './inOrder'
import { isDriverVolume, isPveVolume } from './pveWords'

export interface Leftovers {
  items: string[]
  /** Run on a Proxmox node. */
  commands: string[]
  /** Run against the cluster, with an administrator's kubeconfig. */
  clusterCommands?: string[]
}

/** The CSI volumes of a cluster before its VMs go: [] without the driver or when the VMs stay, null when the cluster cannot be read. */
export async function clusterCsiVolumes(tenantId: string, clusterId: string, destroyingVms = true): Promise<CsiVolume[] | null> {
  if (!destroyingVms) return []
  const rows = await getBricks(tenantId, clusterId)
  if (!rows.some(r => r.brick === 'csi')) return []
  const found = await getClusterWithCredential(tenantId, clusterId)
  if (!found) return []
  try {
    const input = credToInput({ clusterId, credentialVersion: found.row.credentialVersion, cred: found.credential })
    return (await detectInfra(input, rows)).csiVolumes
  } catch {
    return null
  }
}

type CleanupInput = { tenantId: string; clusterId: string; destroyedVms: boolean; deleteVolumes: boolean; volumes: CsiVolume[] | null }

/** The CSI identity: removed with the VMs when ProxCenter made it, otherwise left with its command. */
async function identityLeftovers(input: CleanupInput, identity: CsiIdentity, out: Leftovers): Promise<void> {
  if (input.destroyedVms && identity.managed) {
    // A connection that cannot be loaded still leaves the commands that finish the job.
    const conn = await getConnectionById(identity.connectionId, input.tenantId).catch(() => null)
    const gone = conn ? await removeCsiIdentity(conn, identity) : { left: [`user ${identity.pveUser}`], commands: csiIdentityCommands(identity, 'remove') }
    out.items.push(...gone.left)
    out.commands.push(...gone.commands)
    return
  }
  // A cluster that keeps running still uses the token; a pasted token is the admin's.
  out.items.push(`user ${identity.pveUser}`)
  out.commands.push(...csiIdentityCommands(identity, 'remove'))
}

/** Deletes one volume when asked and possible; true when it is gone. */
async function deleteVolume(conn: PveConn | null, v: CsiVolume, volid: string): Promise<boolean> {
  if (!conn) return false
  try {
    await pveFetch(conn, `/nodes/${encodeURIComponent(v.zone)}/storage/${encodeURIComponent(v.storage)}/content/${encodeURIComponent(volid)}`, { method: 'DELETE' })
    return true
  } catch {
    return false
  }
}

export async function cleanupClusterInfra(input: CleanupInput): Promise<Leftovers> {
  const out: Leftovers = { items: [], commands: [] }
  const identity = await getCsiIdentity(input.tenantId, input.clusterId)
  if (identity) await identityLeftovers(input, identity, out)
  if (!input.destroyedVms) return out
  // Volumes that could not be read may well remain, asked to delete them or not.
  if (input.volumes === null) {
    out.items.push('volumes_unknown')
    return out
  }
  const conn = input.deleteVolumes && input.volumes.length && identity ? await getConnectionById(identity.connectionId, input.tenantId).catch(() => null) : null
  // One deletion at a time: the Proxmox API answers with three workers.
  await inOrder(input.volumes, async v => {
    // Read from the cluster's PersistentVolumes: nothing is deleted, and no
    // command written, for a volume that is not made of Proxmox identifiers.
    if (!isPveVolume(v)) return
    const volid = `${v.storage}:${v.volume}`
    // A PersistentVolume names any volume it likes (the disk of a VM, a
    // template's base): only a volume the driver made, on a storage this
    // cluster's driver was given, is ProxCenter's to delete. The rest is said
    // and left, without a command.
    if (!isDriverVolume(v) || !identity?.storages.includes(v.storage)) {
      out.items.push(`volume ${volid}`)
      return
    }
    if (await deleteVolume(conn, v, volid)) return
    out.items.push(`volume ${volid}`)
    out.commands.push(`pvesm free ${volid}`)
  })
  return out
}
