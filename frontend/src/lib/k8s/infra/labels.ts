// The topology labels the Proxmox CSI driver places volumes by: the region
// is the Proxmox cluster, the zone the Proxmox node the VM of each
// Kubernetes node runs on. Kept current after a VM moves.
import { CoreV1Api, PatchStrategy, setHeaderOptions } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from '@/lib/k8s/server/client'
import { withDeadline } from '@/lib/k8s/server/integrations'
import { REGION_LABEL, ZONE_LABEL } from './bricks'
import { inOrder } from './inOrder'

export interface NodeLink { node: string; pveNode?: string }

/** The labels each linked node lacks or has wrong. */
export function topologyPatches(nodes: { name: string; labels: Record<string, string> }[], links: NodeLink[], region: string): { name: string; labels: Record<string, string> }[] {
  const out: { name: string; labels: Record<string, string> }[] = []
  for (const n of nodes) {
    const zone = links.find(l => l.node === n.name)?.pveNode
    if (!zone) continue
    if (n.labels[REGION_LABEL] === region && n.labels[ZONE_LABEL] === zone) continue
    out.push({ name: n.name, labels: { [REGION_LABEL]: region, [ZONE_LABEL]: zone } })
  }
  return out
}

/** Sets the region and zone of the nodes that need it; the names changed. */
export async function syncTopologyLabels(input: BuildKubeClientInput, region: string, links: NodeLink[]): Promise<string[]> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) throw new Error('cluster credentials unusable')
  const core = built.makeApiClient(CoreV1Api)
  const list: any = await withDeadline(core.listNode({ limit: 500 }))
  const nodes = (list?.items ?? []).map((n: any) => ({ name: String(n?.metadata?.name ?? ''), labels: (n?.metadata?.labels ?? {}) as Record<string, string> }))
  const patches = topologyPatches(nodes, links, region)
  // One node at a time: a small control plane tires under a burst of writes.
  await inOrder(patches, p => withDeadline(core.patchNode({ name: p.name, body: { metadata: { labels: p.labels } } }, setHeaderOptions('Content-Type', PatchStrategy.MergePatch))))
  return patches.map(p => p.name)
}
