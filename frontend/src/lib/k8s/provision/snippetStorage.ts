// The cloud-init snippets of a k3s, RKE2 or kubeadm deployment carry the
// cluster's join tokens and stay on their storage as long as the cluster
// exists. On a shared storage (NFS, CephFS) any machine that mounts it could
// read them and join a node of its own: only a node-local storage is offered
// and accepted.

import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'

import { isLocalSnippetStorage, takesSnippets, type SnippetStorageCandidate } from './snippetStoragePick'

export { isLocalSnippetStorage }

export type SnippetStorageVerdict = 'ok' | 'shared' | 'missing' | 'unreachable'

/** Checks the snippet storage chosen for a deployment on the node it targets (one storage list read). */
export async function checkSnippetStorage(connectionId: string, node: string, storage: string): Promise<SnippetStorageVerdict> {
  let list: SnippetStorageCandidate[]
  try {
    const conn = await getConnectionById(connectionId)
    list = (await pveFetch<SnippetStorageCandidate[]>(conn, `/nodes/${encodeURIComponent(node)}/storage`, {}, { slowRead: true })) ?? []
  } catch {
    return 'unreachable'
  }
  const s = list.find(x => x.storage === storage)
  if (!s || !takesSnippets(s)) return 'missing'
  return s.shared === 1 ? 'shared' : 'ok'
}
