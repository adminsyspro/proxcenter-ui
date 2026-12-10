import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ target: vi.fn(), uses: vi.fn(), cluster: vi.fn(), write: vi.fn() }))
vi.mock('@/lib/backups/targets', () => ({ getTargetWithSecret: (...a: unknown[]) => m.target(...a), targetClusters: (...a: unknown[]) => m.uses(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: unknown[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: { clusterId: string }) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/etcdOps', () => ({ writeEtcdS3Secret: (...a: unknown[]) => m.write(...a) }))

import { rewriteTargetSecrets } from './targetSecrets'

const target = { id: 'b1', name: 'Lab', endpoint: 's3.lab:9000', bucket: 'k8s', folder: 'proxcenter', region: 'eu', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.target.mockResolvedValue(target)
  m.uses.mockResolvedValue([{ clusterId: 'c1', s3Retention: 7 }, { clusterId: 'c2', s3Retention: 5 }, { clusterId: 'gone', s3Retention: 5 }])
  m.cluster.mockImplementation(async (_t: string, id: string) => (id === 'gone' ? null : { row: { name: id === 'c1' ? 'helm-recette' : 'lab-k3s', credentialVersion: 1 }, credential: {} }))
})

describe('rewriteTargetSecrets', () => {
  it('writes the target again in each cluster using it, under its own folder and retention', async () => {
    m.write.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, errorCode: 'unreachable' })
    expect(await rewriteTargetSecrets('t1', 'b1')).toEqual({ updated: ['helm-recette'], failed: ['lab-k3s'] })
    expect(m.uses).toHaveBeenCalledWith('t1', 'b1')
    expect(m.write).toHaveBeenCalledTimes(2)
    expect(m.write.mock.calls[0]).toEqual([{ clusterId: 'c1' }, expect.objectContaining({ folder: 'proxcenter/helm-recette-c1', secretKey: 'SK', retention: 7 })])
  })

  it('counts a cluster that throws as failed, and does nothing for a target gone', async () => {
    m.write.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ ok: true })
    expect(await rewriteTargetSecrets('t1', 'b1')).toEqual({ updated: ['lab-k3s'], failed: ['helm-recette'] })
    m.target.mockResolvedValue(null)
    m.write.mockClear()
    expect(await rewriteTargetSecrets('t1', 'b1')).toEqual({ updated: [], failed: [] })
    expect(m.write).not.toHaveBeenCalled()
  })
})
