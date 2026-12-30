import { CoreV1Api } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import type { GetClusterHealthInput } from './health'

/** How many nodes and pods a cluster holds; null for a figure that could not be read. */
export interface ClusterCounts {
  nodes: number | null
  pods: number | null
}

/** A count is kept a minute: the inventory tree asks on load and on refresh only. */
const TTL_MS = 60_000
const cache = new Map<string, { at: number; value: ClusterCounts }>()

/** Forget every count (tests, or a credential replaced). */
export function clearClusterCounts(): void {
  cache.clear()
}

interface OnePage {
  items?: unknown[]
  metadata?: { _continue?: string; remainingItemCount?: number }
}

/**
 * The size of a list read one item at a time: the item, plus what the API
 * server says remains. Null when there is more and the server does not say
 * how much.
 */
export function countOf(list: OnePage): number | null {
  const read = list.items?.length ?? 0
  if (!list.metadata?._continue) return read
  return typeof list.metadata.remainingItemCount === 'number' ? read + list.metadata.remainingItemCount : null
}

/**
 * Nodes and pods of a cluster for the inventory tree: two lists of a single
 * item each (a few hundred bytes), never the lists themselves.
 */
export async function getClusterCounts(input: GetClusterHealthInput, now = Date.now()): Promise<ClusterCounts> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = cache.get(key)
  if (hit && now - hit.at < TTL_MS) return hit.value

  const built = buildKubeClient(input as BuildKubeClientInput)
  if (!built.ok || !built.makeApiClient) return { nodes: null, pods: null }
  const core = built.makeApiClient(CoreV1Api)
  const [nodes, pods] = await Promise.allSettled([core.listNode({ limit: 1 }), core.listPodForAllNamespaces({ limit: 1 })])
  const value: ClusterCounts = {
    nodes: nodes.status === 'fulfilled' ? countOf(nodes.value as OnePage) : null,
    pods: pods.status === 'fulfilled' ? countOf(pods.value as OnePage) : null,
  }
  cache.set(key, { at: now, value })
  return value
}
