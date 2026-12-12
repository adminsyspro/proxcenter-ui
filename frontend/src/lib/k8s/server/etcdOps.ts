// What ProxCenter reads and writes in a cluster for its etcd snapshots,
// through the Kubernetes API: the snapshots k3s and RKE2 record as
// ETCDSnapshotFile objects (every server's, local and S3), and the Secret the
// servers read their S3 target from at each snapshot.

import { CoreV1Api, CustomObjectsApi } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { parseQuantity } from '../quantity'

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

const PER_CALL_TIMEOUT_MS = 10_000
const SNAPSHOT_LIST_CAP = 500
export const ETCD_S3_SECRET = 'pxc-etcd-s3'
const SECRET_NAMESPACE = 'kube-system'
const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
const MANAGED_BY = 'proxcenter'

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
  })
}

export interface EtcdSnapshot {
  /** The ETCDSnapshotFile's name. */
  id: string
  /** The snapshot's file or object name: what a restore names. */
  name: string
  node: string
  location: 's3' | 'local'
  size: number | null
  createdAt: string | null
  ready: boolean
  error: string | null
}

/** A snapshot's size: a Kubernetes quantity ("247124k", "348700Ki" or a plain number). */
const sizeOf = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const n = parseQuantity(v)
  return Number.isFinite(n) ? n : null
}

/** The snapshots of every server, newest first. `missing` when the cluster has no such kind (not k3s or RKE2, or too old). */
export async function listEtcdSnapshots(input: BuildKubeClientInput): Promise<OpResult<{ snapshots: EtcdSnapshot[]; truncated: boolean }>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const api = built.makeApiClient(CustomObjectsApi)
  try {
    const list = await withDeadline<any>(api.listClusterCustomObject({ group: 'k3s.cattle.io', version: 'v1', plural: 'etcdsnapshotfiles', limit: SNAPSHOT_LIST_CAP }))
    const snapshots: EtcdSnapshot[] = ((list?.items ?? []) as any[]).map(o => ({
      id: String(o?.metadata?.name ?? ''),
      name: String(o?.spec?.snapshotName ?? ''),
      node: String(o?.spec?.nodeName ?? ''),
      location: (o?.spec?.s3 ? 's3' : 'local') as EtcdSnapshot['location'],
      size: sizeOf(o?.status?.size),
      createdAt: o?.status?.creationTime ?? o?.metadata?.creationTimestamp ?? null,
      ready: o?.status?.readyToUse !== false,
      error: o?.status?.error?.message ?? null,
    })).filter(s => s.id && s.name)
    snapshots.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.name.localeCompare(b.name))
    return { ok: true, value: { snapshots, truncated: !!list?.metadata?.continue } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/**
 * Deletes the ETCDSnapshotFile record of a snapshot. It does not delete the
 * file: k3s records again a file still on its server. The caller deletes
 * the file (the orchestrator, on the server) or the S3 object first.
 */
export async function deleteEtcdSnapshot(input: BuildKubeClientInput, id: string): Promise<OpResult<{ deleted: true }>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const api = built.makeApiClient(CustomObjectsApi)
  try {
    await withDeadline(api.deleteClusterCustomObject({ group: 'k3s.cattle.io', version: 'v1', plural: 'etcdsnapshotfiles', name: id }))
    return { ok: true, value: { deleted: true } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

export interface EtcdS3SecretData {
  endpoint: string
  bucket: string
  folder: string
  region: string
  insecure: boolean
  skipTlsVerify: boolean
  accessKey: string
  secretKey: string
  retention: number
}

/**
 * Writes the Secret the servers read their S3 target from
 * (`--etcd-s3-config-secret`), or replaces the one ProxCenter wrote; a Secret
 * of that name ProxCenter did not write is a conflict.
 */
export async function writeEtcdS3Secret(input: BuildKubeClientInput, d: EtcdS3SecretData): Promise<OpResult<{ created: boolean }> & { conflict?: boolean }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const core = built.makeApiClient(CoreV1Api)
  const body = {
    apiVersion: 'v1', kind: 'Secret', type: 'etcd.k3s.cattle.io/s3-config-secret',
    metadata: { name: ETCD_S3_SECRET, namespace: SECRET_NAMESPACE, labels: { [MANAGED_BY_LABEL]: MANAGED_BY } },
    stringData: {
      'etcd-s3-endpoint': d.endpoint, 'etcd-s3-bucket': d.bucket, 'etcd-s3-folder': d.folder, 'etcd-s3-region': d.region || 'us-east-1',
      'etcd-s3-insecure': String(d.insecure), 'etcd-s3-skip-ssl-verify': String(d.skipTlsVerify),
      'etcd-s3-access-key': d.accessKey, 'etcd-s3-secret-key': d.secretKey, 'etcd-s3-retention': String(d.retention),
    },
  }
  try {
    let existing: any = null
    try {
      existing = await withDeadline(core.readNamespacedSecret({ name: ETCD_S3_SECRET, namespace: SECRET_NAMESPACE }))
    } catch (err) {
      if (classifyK8sError(err) !== 'not_found') throw err
    }
    if (!existing) {
      await withDeadline(core.createNamespacedSecret({ namespace: SECRET_NAMESPACE, body }))
      return { ok: true, value: { created: true } }
    }
    if (existing.metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY) return { ok: false, conflict: true }
    await withDeadline(core.replaceNamespacedSecret({
      name: ETCD_S3_SECRET, namespace: SECRET_NAMESPACE, body: { ...body, metadata: { ...body.metadata, resourceVersion: existing.metadata?.resourceVersion } },
    }))
    return { ok: true, value: { created: false } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

/** Deletes the Secret ProxCenter wrote, once the snapshots no longer go to S3. */
export async function deleteEtcdS3Secret(input: BuildKubeClientInput): Promise<OpResult<{ deleted: boolean }>> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const core = built.makeApiClient(CoreV1Api)
  try {
    const existing: any = await withDeadline(core.readNamespacedSecret({ name: ETCD_S3_SECRET, namespace: SECRET_NAMESPACE }))
    if (existing?.metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY) return { ok: true, value: { deleted: false } }
    await withDeadline(core.deleteNamespacedSecret({ name: ETCD_S3_SECRET, namespace: SECRET_NAMESPACE }))
    return { ok: true, value: { deleted: true } }
  } catch (err) {
    if (classifyK8sError(err) === 'not_found') return { ok: true, value: { deleted: false } }
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}
