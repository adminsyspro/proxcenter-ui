import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), create: vi.fn(), replace: vi.fn(), del: vi.fn() }))
vi.mock('./client', () => ({
  buildKubeClient: () => ({
    ok: true,
    makeApiClient: () => ({
      listClusterCustomObject: (...a: unknown[]) => m.list(...a),
      readNamespacedSecret: (...a: unknown[]) => m.read(...a), createNamespacedSecret: (...a: unknown[]) => m.create(...a),
      replaceNamespacedSecret: (...a: unknown[]) => m.replace(...a), deleteNamespacedSecret: (...a: unknown[]) => m.del(...a),
    }),
  }),
}))

import { deleteEtcdS3Secret, listEtcdSnapshots, writeEtcdS3Secret } from './etcdOps'

const input = { clusterId: 'c1', credentialVersion: 1 } as any
const notFound = Object.assign(new Error('not found'), { code: 404, body: { reason: 'NotFound' } })
const secret = { endpoint: 'minio.lab:9000', bucket: 'k8s-backups', folder: 'proxcenter/helm-recette', region: '', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK', retention: 10 }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  for (const f of [m.create, m.replace, m.del]) f.mockResolvedValue({})
})

describe('listEtcdSnapshots', () => {
  it('reads every server\'s snapshots, newest first, with their size as a quantity', async () => {
    m.list.mockResolvedValue({ items: [
      { metadata: { name: 'local-a' }, spec: { snapshotName: 'etcd-snapshot-cp-1-100', nodeName: 'cp-1' }, status: { size: '247124k', creationTime: '2026-12-10T09:00:00Z', readyToUse: true } },
      { metadata: { name: 's3-b' }, spec: { snapshotName: 'pxc-manual-cp-1-200', nodeName: 'cp-1', s3: { bucket: 'b' } }, status: { size: '1Ki', creationTime: '2026-12-10T10:00:00Z', readyToUse: false, error: { message: 'upload failed' } } },
      { metadata: { name: '' }, spec: {} },
    ] })
    const r = await listEtcdSnapshots(input)
    expect(m.list.mock.calls[0][0]).toMatchObject({ group: 'k3s.cattle.io', version: 'v1', plural: 'etcdsnapshotfiles' })
    expect(r.value!.snapshots).toEqual([
      { id: 's3-b', name: 'pxc-manual-cp-1-200', node: 'cp-1', location: 's3', size: 1024, createdAt: '2026-12-10T10:00:00Z', ready: false, error: 'upload failed' },
      { id: 'local-a', name: 'etcd-snapshot-cp-1-100', node: 'cp-1', location: 'local', size: 247124000, createdAt: '2026-12-10T09:00:00Z', ready: true, error: null },
    ])
  })
})

describe('the S3 Secret', () => {
  it('is created with the keys k3s reads, labelled as ProxCenter\'s', async () => {
    m.read.mockRejectedValue(notFound)
    expect(await writeEtcdS3Secret(input, secret)).toEqual({ ok: true, value: { created: true } })
    const body = m.create.mock.calls[0][0].body
    expect(body.type).toBe('etcd.k3s.cattle.io/s3-config-secret')
    expect(body.metadata).toMatchObject({ name: 'pxc-etcd-s3', namespace: 'kube-system', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } })
    expect(body.stringData).toMatchObject({ 'etcd-s3-endpoint': 'minio.lab:9000', 'etcd-s3-folder': 'proxcenter/helm-recette', 'etcd-s3-insecure': 'true', 'etcd-s3-region': 'us-east-1', 'etcd-s3-secret-key': 'SK', 'etcd-s3-retention': '10' })
  })

  it('replaces only the one ProxCenter wrote', async () => {
    m.read.mockResolvedValue({ metadata: { resourceVersion: '7', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } } })
    expect(await writeEtcdS3Secret(input, secret)).toEqual({ ok: true, value: { created: false } })
    expect(m.replace.mock.calls[0][0].body.metadata.resourceVersion).toBe('7')
    m.read.mockResolvedValue({ metadata: { labels: {} } })
    expect(await writeEtcdS3Secret(input, secret)).toEqual({ ok: false, conflict: true })
    expect(await deleteEtcdS3Secret(input)).toEqual({ ok: true, value: { deleted: false } })
    expect(m.del).not.toHaveBeenCalled()
  })
})
