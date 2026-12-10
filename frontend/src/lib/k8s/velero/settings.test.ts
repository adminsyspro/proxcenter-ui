import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ find: vi.fn(), upsert: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesVeleroSettings: { findUnique: (...a: unknown[]) => m.find(...a), upsert: (...a: unknown[]) => m.upsert(...a) } } }))

import { getVeleroSettings, saveVeleroSettings } from './settings'

const row = {
  clusterId: 'c1', tenantId: 't1', targetId: 'b1', status: 'installing', operationId: 'op-1', error: null, updatedBy: 'u1', updatedAt: new Date('2026-12-11T09:00:00Z'),
  target: { id: 'b1', tenantId: 't1', name: 'Lab', endpoint: 's3.lab:9000', bucket: 'k8s', region: '', folder: 'proxcenter', insecure: true, skipTlsVerify: false, accessKey: 'AK', secretKeyEnc: 'enc', createdAt: new Date(0), updatedAt: new Date(0) },
}

beforeEach(() => { m.find.mockReset(); m.upsert.mockReset().mockResolvedValue(row) })

describe('Velero settings', () => {
  it('reads what ProxCenter installed, the storage without its secret key', async () => {
    m.find.mockResolvedValue(row)
    const s = await getVeleroSettings('c1')
    expect(s).toMatchObject({ status: 'installing', operationId: 'op-1', error: null, target: { id: 'b1', name: 'Lab' }, updatedAt: '2026-12-11T09:00:00.000Z' })
    expect(JSON.stringify(s)).not.toMatch(/secretKeyEnc|enc"/)
    m.find.mockResolvedValue(null)
    expect(await getVeleroSettings('c1')).toBeNull()
  })

  it('records an install, then its outcome', async () => {
    await saveVeleroSettings('t1', 'c1', { targetId: 'b1', status: 'installing', operationId: 'op-1', error: null }, 'u1')
    expect(m.upsert).toHaveBeenCalledWith({
      where: { clusterId: 'c1' },
      create: { clusterId: 'c1', tenantId: 't1', targetId: 'b1', status: 'installing', operationId: 'op-1', error: null, updatedBy: 'u1' },
      update: { tenantId: 't1', targetId: 'b1', status: 'installing', operationId: 'op-1', error: null, updatedBy: 'u1' },
    })
  })
})
