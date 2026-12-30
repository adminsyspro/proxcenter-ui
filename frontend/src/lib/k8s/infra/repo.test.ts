import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  brick: { findMany: vi.fn(), updateMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn(), count: vi.fn() },
  identity: { findFirst: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesInfraBrick: db.brick, kubernetesCsiIdentity: db.identity } }))
vi.mock('@/lib/crypto/secret', () => ({ encryptSecret: (s: string) => `enc(${s})`, decryptSecret: (s: string) => s.replace(/^enc\((.*)\)$/, '$1') }))

import { attachRunBricks, getCsiIdentity, recordRunBricks, saveCsiIdentity, setBrickStatus } from './repo'

beforeEach(() => { for (const t of Object.values(db)) for (const f of Object.values(t)) f.mockReset() })

describe('infra repo', () => {
  it('keeps the bricks chosen at deployment by run, then hands them to the cluster', async () => {
    await recordRunBricks('t1', 'run-1', [{ brick: 'csi', options: { storages: ['ZFS-Pool'] } }, { brick: 'metallb', options: { range: '10.42.0.200-10.42.0.210' } }], 'a@b')
    expect(db.brick.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ tenantId: 't1', runId: 'run-1', brick: 'csi', status: 'pending', clusterId: null }),
      expect.objectContaining({ brick: 'metallb', status: 'pending' }),
    ])
    db.brick.updateMany.mockResolvedValue({ count: 2 })
    expect(await attachRunBricks('t1', 'run-1', 'c1')).toBe(2)
    expect(db.brick.updateMany.mock.calls[0][0]).toEqual({ where: { tenantId: 't1', runId: 'run-1', clusterId: null }, data: { clusterId: 'c1' } })
  })

  it('keeps one set of bricks when the same deployment is asked twice (idempotency key)', async () => {
    db.brick.count.mockResolvedValue(2)
    await recordRunBricks('t1', 'run-1', [{ brick: 'csi', options: {} }], 'a@b')
    expect(db.brick.count).toHaveBeenCalledWith({ where: { tenantId: 't1', runId: 'run-1' } })
    expect(db.brick.createMany).not.toHaveBeenCalled()
  })

  it('moves a brick through its states', async () => {
    await setBrickStatus('t1', 'c1', 'csi', { status: 'failed', error: 'x' })
    expect(db.brick.updateMany.mock.calls[0][0]).toEqual({ where: { tenantId: 't1', clusterId: 'c1', brick: 'csi' }, data: { status: 'failed', error: 'x' } })
  })

  it('stores the CSI token encrypted and gives it back decrypted, server side', async () => {
    await saveCsiIdentity('t1', 'c1', { connectionId: 'k', pveUser: 'pxc-csi-a@pve', tokenId: 'pxc-csi-a@pve!csi', secret: 's3cret', managed: true, storages: ['ZFS-Pool'], vmids: [101] })
    const saved = db.identity.upsert.mock.calls[0][0]
    expect(saved.create.tokenEnc).toBe('enc(s3cret)')
    expect(JSON.stringify(saved)).not.toContain('"s3cret"')
    db.identity.findFirst.mockResolvedValue({ clusterId: 'c1', tenantId: 't1', connectionId: 'k', pveUser: 'u', tokenId: 'u!csi', tokenEnc: 'enc(s3cret)', managed: true, storages: ['ZFS-Pool'], vmids: [101] })
    expect(await getCsiIdentity('t1', 'c1')).toMatchObject({ secret: 's3cret', managed: true, vmids: [101] })
  })
})
