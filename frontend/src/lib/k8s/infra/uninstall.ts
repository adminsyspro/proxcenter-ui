// The end of a brick's uninstall, once the orchestrator removed its chart:
// the CSI identity goes (only now: removed earlier, a failed uninstall would
// leave the driver running with a deleted token); for Kyverno, any webhook
// configuration it left behind and its rules; then the brick's record.
import { getConnectionById } from '@/lib/connections/getConnection'
import type { BrickId } from './bricks'
import type { Leftovers } from './cleanup'
import { csiIdentityCommands, removeCsiIdentity } from './pveIdentity'
import { deleteBrick, deleteCsiIdentity, getCsiIdentity } from './repo'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import { removeKyvernoKinds, removeKyvernoWebhooks } from '@/lib/k8s/policies/cluster'
import { clearDiscoveryCache } from '@/lib/k8s/server/discovery'
import { deletePolicySettings } from '@/lib/k8s/policies/settings'

export async function finishUninstall(tenantId: string, clusterId: string, brick: BrickId, input?: BuildKubeClientInput): Promise<Leftovers> {
  const out: Leftovers = { items: [], commands: [] }
  if (brick === 'kyverno') {
    // A webhook still registered for a Kyverno that is gone would hold every request it matches;
    // the kinds its chart keeps go too, when they hold nothing.
    const left = input ? [...await removeKyvernoWebhooks(input), ...await removeKyvernoKinds(input)] : ['unreachable']
    for (const w of left) {
      out.items.push(w)
      out.commands.push(w.includes('/') ? `kubectl delete ${w}` : 'kubectl delete validatingwebhookconfigurations,mutatingwebhookconfigurations -l webhook.kyverno.io/managed-by=kyverno')
    }
    await deletePolicySettings(tenantId, clusterId)
    // The explorer offers the Policies view by the API groups served: read them again.
    clearDiscoveryCache()
  }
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
