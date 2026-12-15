import { clusterFolder, listS3Objects, type S3CheckCode, type S3Guard } from '@/lib/backups/s3'
import { getTargetWithSecret } from '@/lib/backups/targets'
import { isSingleLabelHost } from '@/lib/k8s/server/providerInfra'
import { tenantInfraGuard } from '@/lib/k8s/server/tenantGuard'
import type { EtcdSnapshot } from '@/lib/k8s/server/etcdOps'

/** A snapshot file as the distribution names it (base name, node, timestamp, an optional .zip). */
const SNAPSHOT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/

/** The id of a snapshot read from S3 rather than from the cluster's ETCDSnapshotFile records. */
export const S3_SNAPSHOT_ID_PREFIX = 's3obj-'

/**
 * The node a snapshot was taken on, read from its name (`<name>-<node>-<timestamp>`):
 * the longest of the cluster's node names found there, '' when none is.
 */
export function nodeOfSnapshot(name: string, nodes: string[]): string {
  return nodes.filter(n => n && name.includes(`-${n}-`)).sort((a, b) => b.length - a.length)[0] ?? ''
}

/**
 * What a request to a tenant's S3 target refuses on top of the SSRF policy,
 * as the target test does: the provider's infrastructure, and a bare host
 * name (a container of the installation) for a tenant. blocked: the endpoint
 * is refused before any request.
 */
export async function s3TargetGuard(endpoint: string): Promise<{ guard: S3Guard; blocked: boolean }> {
  const guard: S3Guard = await tenantInfraGuard()
  return { guard, blocked: !!guard.blockAlso && isSingleLabelHost(endpoint) }
}

export type S3SnapshotList =
  | { ok: true; snapshots: EtcdSnapshot[]; truncated: boolean }
  | { ok: false; code: S3CheckCode | 'target_not_found' }

/**
 * The etcd snapshots a cluster copied to its S3 target, read from the bucket
 * itself: what is left to restore when the cluster no longer answers. Only
 * the files right in the cluster's folder count (k3s and RKE2 keep their
 * metadata in a sub-folder).
 */
export async function listEtcdS3Snapshots(tenantId: string, cluster: { id: string; name: string }, targetId: string, nodes: string[]): Promise<S3SnapshotList> {
  const target = await getTargetWithSecret(tenantId, targetId)
  if (!target) return { ok: false, code: 'target_not_found' }
  const folder = clusterFolder(target.folder, cluster.name, cluster.id)
  const { guard, blocked } = await s3TargetGuard(target.endpoint)
  if (blocked) return { ok: false, code: 'blocked' }
  const listed = await listS3Objects(target, `${folder}/`, new Date(), guard)
  // `in` narrows the union in the non-strict build, `ok` does not.
  if ('code' in listed) return { ok: false, code: listed.code }
  const snapshots: EtcdSnapshot[] = listed.objects
    .map(o => ({ o, name: o.key.slice(folder.length + 1) }))
    .filter(({ name }) => SNAPSHOT_FILE.test(name))
    .map(({ o, name }) => ({
      id: `${S3_SNAPSHOT_ID_PREFIX}${name}`,
      name,
      node: nodeOfSnapshot(name, nodes),
      location: 's3' as const,
      size: o.size,
      createdAt: o.lastModified,
      ready: true,
      error: null,
    }))
  snapshots.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.name.localeCompare(b.name))
  return { ok: true, snapshots, truncated: listed.truncated }
}
