import { beforeEach, describe, expect, it, vi } from 'vitest'

const listS3Objects = vi.fn()
const getTargetWithSecret = vi.fn()
vi.mock('@/lib/backups/s3', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/backups/s3')>()), listS3Objects: (...a: unknown[]) => listS3Objects(...a) }))
vi.mock('@/lib/backups/targets', () => ({ getTargetWithSecret: (...a: unknown[]) => getTargetWithSecret(...a) }))
const tenantInfraGuard = vi.fn()
vi.mock('@/lib/k8s/server/tenantGuard', () => ({ tenantInfraGuard: () => tenantInfraGuard() }))

import { listEtcdS3Snapshots, nodeOfSnapshot, s3TargetGuard } from './s3Snapshots'

const target = { id: 't1', name: 'Lab', endpoint: 'minio.lab:9000', bucket: 'k8s-backups', region: '', folder: 'proxcenter', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK' }
const cluster = { id: 'cmxmbr08j0000rgsekxgeqren', name: 'etcd296-repro' }
const folder = 'proxcenter/etcd296-repro-kxgeqren'

beforeEach(() => {
  listS3Objects.mockReset()
  getTargetWithSecret.mockReset().mockResolvedValue(target)
  tenantInfraGuard.mockReset().mockResolvedValue({})
})

describe('nodeOfSnapshot', () => {
  it('reads the node from the snapshot name, the longest matching node first', () => {
    const nodes = ['c-cp-1', 'c-cp-10', 'c-worker-1']
    expect(nodeOfSnapshot('pxc-manual-c-cp-10-1797196779', nodes)).toBe('c-cp-10')
    expect(nodeOfSnapshot('etcd-snapshot-c-cp-1-1797196779.zip', nodes)).toBe('c-cp-1')
    expect(nodeOfSnapshot('etcd-snapshot-elsewhere-1797196779', nodes)).toBe('')
    expect(nodeOfSnapshot('x--1', [''])).toBe('')
    // Both names are in it: the longer one is the node.
    expect(nodeOfSnapshot('pxc-manual-k3s-cp-1-1797196779', ['cp-1', 'k3s-cp-1'])).toBe('k3s-cp-1')
  })
})

describe('listEtcdS3Snapshots', () => {
  it('lists the snapshot files of the cluster folder, newest first, the metadata left out', async () => {
    listS3Objects.mockResolvedValue({
      ok: true, truncated: false,
      objects: [
        { key: `${folder}/pxc-manual-etcd296-repro-cp-1-1797195450`, size: 9089056, lastModified: '2026-12-13T20:57:29.000Z' },
        { key: `${folder}/.metadata/pxc-manual-etcd296-repro-cp-1-1797195450`, size: 120, lastModified: '2026-12-13T20:57:29.000Z' },
        { key: `${folder}/pxc-manual-etcd296-repro-cp-1-1797196779`, size: 9089056, lastModified: '2026-12-13T21:19:39.000Z' },
        { key: `${folder}/`, size: 0, lastModified: null },
      ],
    })
    const r = await listEtcdS3Snapshots('default', cluster, 't1', ['etcd296-repro-cp-1'])
    expect(getTargetWithSecret).toHaveBeenCalledWith('default', 't1')
    expect(listS3Objects).toHaveBeenCalledWith(target, `${folder}/`, expect.any(Date), {})
    expect(r).toEqual({
      ok: true, truncated: false,
      snapshots: [
        { id: 's3obj-pxc-manual-etcd296-repro-cp-1-1797196779', name: 'pxc-manual-etcd296-repro-cp-1-1797196779', node: 'etcd296-repro-cp-1', location: 's3', size: 9089056, createdAt: '2026-12-13T21:19:39.000Z', ready: true, error: null },
        { id: 's3obj-pxc-manual-etcd296-repro-cp-1-1797195450', name: 'pxc-manual-etcd296-repro-cp-1-1797195450', node: 'etcd296-repro-cp-1', location: 's3', size: 9089056, createdAt: '2026-12-13T20:57:29.000Z', ready: true, error: null },
      ],
    })
  })

  it('says why the copies could not be read', async () => {
    getTargetWithSecret.mockResolvedValueOnce(null)
    expect(await listEtcdS3Snapshots('default', cluster, 'gone', [])).toEqual({ ok: false, code: 'target_not_found' })
    expect(listS3Objects).not.toHaveBeenCalled()
    listS3Objects.mockResolvedValueOnce({ ok: false, code: 'auth_failed', status: 403 })
    expect(await listEtcdS3Snapshots('default', cluster, 't1', [])).toEqual({ ok: false, code: 'auth_failed' })
  })
})

describe('the tenant guard on S3 targets', () => {
  const blockAlso = (ip: string) => ip === '10.42.0.101'

  it('refuses a bare host name for a tenant, before any request', async () => {
    tenantInfraGuard.mockResolvedValue({ blockAlso })
    expect(await s3TargetGuard('orchestrator:8080')).toEqual({ guard: { blockAlso }, blocked: true })
    getTargetWithSecret.mockResolvedValueOnce({ ...target, endpoint: 'postgres:5432' })
    expect(await listEtcdS3Snapshots('tenant-b', cluster, 't1', [])).toEqual({ ok: false, code: 'blocked' })
    expect(listS3Objects).not.toHaveBeenCalled()
  })

  it('hands the provider infrastructure block to the request for a tenant', async () => {
    tenantInfraGuard.mockResolvedValue({ blockAlso })
    listS3Objects.mockResolvedValueOnce({ ok: false, code: 'blocked' })
    getTargetWithSecret.mockResolvedValueOnce({ ...target, endpoint: '10.42.0.101:8006' })
    expect(await listEtcdS3Snapshots('tenant-b', cluster, 't1', [])).toEqual({ ok: false, code: 'blocked' })
    expect(listS3Objects.mock.calls[0][3]).toEqual({ blockAlso })
  })

  it('leaves the provider free to name its own hosts', async () => {
    expect(await s3TargetGuard('minio:9000')).toEqual({ guard: {}, blocked: false })
  })
})
