// Pieces the infrastructure routes share: who acts, the install context of a
// cluster, and the identity as the interface may see it (never its token).
import type { InstallContext } from '@/lib/k8s/infra/install'
import type { CsiIdentity } from '@/lib/k8s/infra/repo'

export { actorName } from '@/lib/k8s/infra/actor'

export function contextOf(access: { tenantId: string; clusterId: string; clusterName: string; credential: InstallContext['cred']; input: InstallContext['input'] }, by: string): InstallContext {
  return { tenantId: access.tenantId, clusterId: access.clusterId, clusterName: access.clusterName, cred: access.credential, input: access.input, by }
}

export function identityView(id: CsiIdentity | null) {
  if (!id) return null
  return { managed: id.managed, pveUser: id.pveUser, tokenId: id.tokenId, storages: id.storages, vmids: id.vmids }
}
