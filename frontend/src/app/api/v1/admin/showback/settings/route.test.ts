/**
 * GET /api/v1/admin/showback/settings: the storages offered for a price are
 * those the usage history measures apart, the storage policies' and the vDC
 * primary storages (roadmap#309), each once.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ listVdcs: vi.fn() }))

vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_: unknown, fn: unknown) => fn }))
vi.mock('@/lib/vdc', () => ({ listVdcs: h.listVdcs }))
vi.mock('@/lib/vdc/showback/guard', () => ({ requireShowbackSettings: async () => null }))
vi.mock('@/lib/vdc/showback/settings', () => ({
  loadShowbackSettings: async () => ({ rates: {}, vdcRates: [], storageRates: [] }),
  saveShowbackSettings: vi.fn(),
  showbackSettingsSchema: {},
}))

import { GET } from './route'

beforeEach(() => {
  h.listVdcs.mockReset()
})

describe('GET /api/v1/admin/showback/settings', () => {
  it('offers the primary storages of the vDCs and the storages of their policies, each once, sorted', async () => {
    h.listVdcs.mockResolvedValue([
      { id: 'a', name: 'A', primaryStorage: 'lvm-main', storagePolicies: [{ storageId: 'ceph-nvme' }] },
      { id: 'b', name: 'B', primaryStorage: 'ceph-nvme', storagePolicies: [] },
      { id: 'c', name: 'C', primaryStorage: null, storagePolicies: [{ storageId: 'ceph-hdd' }] },
    ])

    const res = await GET()
    const body = await res.json()

    expect(body.data.storages).toEqual(['ceph-hdd', 'ceph-nvme', 'lvm-main'])
  })
})
