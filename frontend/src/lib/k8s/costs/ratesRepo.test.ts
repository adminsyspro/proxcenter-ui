import { describe, it, expect, vi, beforeEach } from 'vitest'

const db = vi.hoisted(() => ({ findFirst: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesCostRates: db } }))
vi.mock('@prisma/client', () => ({ Prisma: { DbNull: 'DB_NULL' } }))

import { deleteClusterRates, getClusterRates, saveClusterRates } from './ratesRepo'

const row = { currency: 'EUR', cpuHourly: 0.01, ramGibHourly: 0.001, storageGibHourly: 0, basis: null, updatedBy: 'a@b', updatedAt: new Date('2026-11-29T20:00:00Z') }

beforeEach(() => { for (const f of Object.values(db)) f.mockReset() })

describe('ratesRepo', () => {
  it('reads a cluster\'s prices of the tenant, with their basis', async () => {
    db.findFirst.mockResolvedValue({ ...row, basis: { serverMonthly: 400, cpuShare: 0.67, vcpus: 64, ramGib: 512 } })
    expect(await getClusterRates('t1', 'c1')).toEqual({
      currency: 'EUR', cpu: 0.01, ram: 0.001, storage: 0, updatedBy: 'a@b', updatedAt: '2026-11-29T20:00:00.000Z',
      basis: { serverMonthly: 400, cpuShare: 0.67, vcpus: 64, ramGib: 512 },
    })
    expect(db.findFirst).toHaveBeenCalledWith({ where: { tenantId: 't1', clusterId: 'c1' } })
    db.findFirst.mockResolvedValue(null)
    expect(await getClusterRates('t1', 'c1')).toBeNull()
    db.findFirst.mockResolvedValue({ ...row, currency: 'XYZ' })
    expect(await getClusterRates('t1', 'c1')).toBeNull()
  })
  it('saves with SQL NULL for a missing basis, and deletes', async () => {
    db.upsert.mockResolvedValue(row)
    await saveClusterRates('t1', 'c1', { currency: 'EUR', cpu: 0.01, ram: 0.001, storage: 0 }, undefined, 'a@b')
    expect(db.upsert.mock.calls[0][0]).toMatchObject({ where: { clusterId: 'c1' }, create: { clusterId: 'c1', tenantId: 't1', basis: 'DB_NULL', cpuHourly: 0.01 } })
    db.deleteMany.mockResolvedValue({ count: 1 })
    expect(await deleteClusterRates('t1', 'c1')).toBe(true)
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { tenantId: 't1', clusterId: 'c1' } })
    db.deleteMany.mockResolvedValue({ count: 0 })
    expect(await deleteClusterRates('t1', 'c1')).toBe(false)
  })
})
