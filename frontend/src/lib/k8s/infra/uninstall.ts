// The end of a brick's uninstall, once the orchestrator removed its chart:
// the CSI identity goes (only now: removed earlier, a failed uninstall would
// leave the driver running with a deleted token), then the brick's record.
import { getConnectionById } from '@/lib/connections/getConnection'
import type { BrickId } from './bricks'
import type { Leftovers } from './cleanup'
import { csiIdentityCommands, removeCsiIdentity } from './pveIdentity'
import { deleteBrick, deleteCsiIdentity, getCsiIdentity } from './repo'

export async function finishUninstall(tenantId: string, clusterId: string, brick: BrickId): Promise<Leftovers> {
  const out: Leftovers = { items: [], commands: [] }
  if (brick === 'csi') {
    const identity = await getCsiIdentity(tenantId, clusterId)
    if (identity?.managed) {
      const gone = await removeCsiIdentity(await getConnectionById(identity.connectionId, tenantId), identity)
      out.items.push(...gone.left)
      out.commands.push(...gone.commands)
      // An identity Proxmox would not let go stays on record: the cluster's deletion tries again.
      if (gone.left.length === 0) await deleteCsiIdentity(tenantId, clusterId)
    } else if (identity) {
      // A token pasted by hand is its admin's to remove.
      out.items.push(`user ${identity.pveUser}`)
      out.commands.push(...csiIdentityCommands(identity, 'remove'))
      await deleteCsiIdentity(tenantId, clusterId)
    }
  }
  await deleteBrick(tenantId, clusterId, brick)
  return out
}
