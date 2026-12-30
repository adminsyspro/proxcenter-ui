import { listClusters, getClusterWithCredential } from '../repository'
import { credToInput } from '../orchestrator'
import { listWorkloadImages, type WorkloadImage } from '../server/registryOps'
import { parseImageRef, normalizeHost } from './imageRef'

// Which workloads of the tenant's clusters run images of a registry. The
// workload lists are read on demand (the Registries tab, a refresh), cluster
// after cluster three at a time, and kept 30 s per tenant: opening several
// registries in a row reads each cluster once.

export const USAGE_TTL_MS = 30_000
const CLUSTER_CONCURRENCY = 3

export interface ImageUse {
  clusterId: string
  clusterName: string
  kind: WorkloadImage['kind']
  namespace: string
  name: string
  container: string
  image: string
  tag?: string
  digest?: string
}

export interface ClusterScan {
  clusterId: string
  clusterName: string
  ok: boolean
  truncated: boolean
  error?: string
}

interface IndexedImage extends ImageUse {
  host: string
  repository: string
}

export interface TenantImageIndex {
  images: IndexedImage[]
  clusters: ClusterScan[]
  readAt: number
}

const cache = new Map<string, { at: number; index: Promise<TenantImageIndex> }>()

async function scanCluster(tenantId: string, cluster: { id: string; name: string }): Promise<{ scan: ClusterScan; images: IndexedImage[] }> {
  const base = { clusterId: cluster.id, clusterName: cluster.name }
  const found = await getClusterWithCredential(tenantId, cluster.id)
  if (!found) return { scan: { ...base, ok: false, truncated: false, error: 'not_found' }, images: [] }
  const r = await listWorkloadImages(credToInput({ clusterId: cluster.id, credentialVersion: found.row.credentialVersion, cred: found.credential }))
  if (!r.ok || !r.value) return { scan: { ...base, ok: false, truncated: false, error: r.errorCode ?? 'unreachable' }, images: [] }
  const images: IndexedImage[] = []
  for (const w of r.value.images) {
    const ref = parseImageRef(w.image)
    if (!ref) continue
    images.push({ ...base, ...w, host: ref.host, repository: ref.repository, ...(ref.tag ? { tag: ref.tag } : {}), ...(ref.digest ? { digest: ref.digest } : {}) })
  }
  return { scan: { ...base, ok: true, truncated: r.value.truncated }, images }
}

async function buildIndex(tenantId: string): Promise<TenantImageIndex> {
  const clusters: { id: string; name: string }[] = await listClusters(tenantId)
  const results: { scan: ClusterScan; images: IndexedImage[] }[] = []
  for (let i = 0; i < clusters.length; i += CLUSTER_CONCURRENCY) {
    results.push(...(await Promise.all(clusters.slice(i, i + CLUSTER_CONCURRENCY).map(c => scanCluster(tenantId, c)))))
  }
  return { images: results.flatMap(r => r.images), clusters: results.map(r => r.scan), readAt: Date.now() }
}

/** The tenant's index, read again when older than USAGE_TTL_MS or when `refresh` asks. */
export function tenantImageIndex(tenantId: string, refresh = false, now = Date.now()): Promise<TenantImageIndex> {
  const hit = cache.get(tenantId)
  // A refresh never rereads within the TTL floor either: the page cannot hammer the clusters.
  if (hit && now - hit.at < USAGE_TTL_MS && (!refresh || now - hit.at < 5_000)) return hit.index
  const index = buildIndex(tenantId)
  cache.set(tenantId, { at: now, index })
  index.catch(() => cache.delete(tenantId))
  return index
}

export function clearImageIndex(tenantId?: string): void {
  if (tenantId) cache.delete(tenantId)
  else cache.clear()
}

/** The uses of the registry's images, by repository path. */
export function usesOfRegistry(index: TenantImageIndex, registryHost: string): Record<string, ImageUse[]> {
  const host = normalizeHost(registryHost)
  const out: Record<string, ImageUse[]> = {}
  for (const { host: h, repository, ...use } of index.images) {
    if (h !== host) continue
    const list = out[repository] ?? []
    list.push(use)
    out[repository] = list
  }
  return out
}
