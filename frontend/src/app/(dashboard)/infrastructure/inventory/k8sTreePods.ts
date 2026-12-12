import type { ResourceListItem } from '@/lib/k8s/types'

export interface K8sTreePods {
  // By scheduling node: the rows under a node (unscheduled pods are left out).
  byNode: Record<string, ResourceListItem[]>
  // By namespace: the rows under a namespace, for a project member's tree.
  byNamespace: Record<string, ResourceListItem[]>
}

/** Buckets a cluster's pods for the inventory tree, once per fetch. */
export function bucketK8sPods(items: readonly ResourceListItem[]): K8sTreePods {
  const byNode: Record<string, ResourceListItem[]> = {}
  const byNamespace: Record<string, ResourceListItem[]> = {}

  for (const p of items) {
    if (p.namespace) (byNamespace[p.namespace] ??= []).push(p)
    const node = p.summary?.node

    if (node) (byNode[node] ??= []).push(p)
  }

  return { byNode, byNamespace }
}
