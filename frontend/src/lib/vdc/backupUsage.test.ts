// The backup quota of a vDC (maxBackups): the PBS backups of its pool guests,
// counted the way the usage display counts them, and enforced before a backup
// a tenant starts by hand.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { pbsFetchMock, pveStorageFindManyMock, nsFindManyMock, connFindUniqueMock, resolveMock, pveFetchMock } = vi.hoisted(() => ({
  pbsFetchMock: vi.fn(),
  pveStorageFindManyMock: vi.fn(),
  nsFindManyMock: vi.fn(),
  connFindUniqueMock: vi.fn(),
  resolveMock: vi.fn(),
  pveFetchMock: vi.fn(),
}))

vi.mock('@/lib/proxmox/pbs-client', () => ({ pbsFetch: (...a: unknown[]) => pbsFetchMock(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveFetchMock(...a) }))
vi.mock('@/lib/crypto/secret', () => ({ decryptSecret: (s: string) => `plain-${s}` }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    vdcPbsNamespace: { findMany: (...a: unknown[]) => nsFindManyMock(...a) },
    vdcPbsPveStorage: { findMany: (...a: unknown[]) => pveStorageFindManyMock(...a) },
    connection: { findUnique: (...a: unknown[]) => connFindUniqueMock(...a) },
  },
}))
vi.mock('./quota', () => ({ resolveVdcForTenant: (...a: unknown[]) => resolveMock(...a) }))

import { checkVdcBackupQuota, countVdcBackups, vdcBackupQuotaRefusal } from './backupUsage'
import { QuotaUnverifiableError } from './quotaErrors'

const snaps = (ids: string[]) => ids.map(id => ({ 'backup-id': id, 'backup-type': 'vm' }))
const VMIDS = new Set(['101', '102'])

let datastores: Record<string, unknown>

beforeEach(() => {
  datastores = {
    ds1: snaps(['101', '101', '102', '999', '999']),
    ds2: snaps(['102', '102', '999', '999']),
  }
  nsFindManyMock.mockReset().mockResolvedValue([
    { pbsConnectionId: 'pbs-1', datastore: 'ds1', namespace: 'tenant-a' },
    { pbsConnectionId: 'pbs-1', datastore: 'ds2', namespace: '' },
  ])
  connFindUniqueMock.mockReset().mockResolvedValue({ baseUrl: 'https://pbs', apiTokenEnc: 'enc', insecureTLS: false })
  pbsFetchMock.mockReset().mockImplementation(async (_c: unknown, path: string) => {
    const ds = /datastore\/([^/]+)\//.exec(path)?.[1] ?? ''
    const answer = datastores[ds]
    if (answer instanceof Error) throw answer
    return answer
  })
  resolveMock.mockReset()
  pveStorageFindManyMock.mockReset().mockResolvedValue([{ pveStorageName: 'pbs-t-a' }])
  pveFetchMock.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

describe('countVdcBackups', () => {
  it('counts the backups of the pool guests across every PBS binding', async () => {
    expect(await countVdcBackups('vdc-1', VMIDS)).toEqual({ count: 5, complete: true })
    expect(pbsFetchMock).toHaveBeenCalledWith(
      { baseUrl: 'https://pbs', apiToken: 'plain-enc', insecureDev: false, tls: null },
      '/admin/datastore/ds1/snapshots?ns=tenant-a',
    )
  })

  it('reports an incomplete count when a datastore cannot be read', async () => {
    datastores.ds2 = new Error('PBS unreachable')

    expect(await countVdcBackups('vdc-1', VMIDS)).toEqual({ count: 3, complete: false })
  })

  it('is complete and zero for a vDC bound to no PBS', async () => {
    nsFindManyMock.mockResolvedValue([])

    expect(await countVdcBackups('vdc-1', VMIDS)).toEqual({ count: 0, complete: true })
  })
})

describe('checkVdcBackupQuota', () => {
  it('allows without reading PBS when no limit is set', async () => {
    expect(await checkVdcBackupQuota('vdc-1', null, VMIDS, 5)).toEqual({ allowed: true, violations: [] })
    expect(pbsFetchMock).not.toHaveBeenCalled()
  })

  it('allows up to the limit', async () => {
    expect((await checkVdcBackupQuota('vdc-1', 6, VMIDS, 1)).allowed).toBe(true)
  })

  it('refuses past the limit, counting every guest of the request', async () => {
    expect(await checkVdcBackupQuota('vdc-1', 7, VMIDS, 3)).toEqual({
      allowed: false,
      violations: ['Backups: 5/7 used, +3 requested exceeds quota'],
    })
  })

  it('refuses as unverifiable when the count is incomplete', async () => {
    datastores.ds1 = new Error('PBS unreachable')

    await expect(checkVdcBackupQuota('vdc-1', 10, VMIDS, 1)).rejects.toBeInstanceOf(QuotaUnverifiableError)
  })

  it('does not refuse a vDC bound to no PBS', async () => {
    nsFindManyMock.mockResolvedValue([])

    expect((await checkVdcBackupQuota('vdc-1', 0, VMIDS, 0)).allowed).toBe(true)
  })
})

describe('vdcBackupQuotaRefusal', () => {
  const CONN = { id: 'conn-1' }
  const vdc = (maxBackups: number | null) => ({ vdcId: 'vdc-1', poolName: 'vdc-t-a', quota: { maxBackups } })

  it('is null for a caller with no vDC on the connection (provider)', async () => {
    resolveMock.mockResolvedValue(null)

    expect(await vdcBackupQuotaRefusal('default', 'conn-1', CONN, 3)).toBeNull()
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('answers 409 with the violation when the request goes past maxBackups', async () => {
    resolveMock.mockResolvedValue(vdc(7))
    pveFetchMock.mockResolvedValue({ members: [{ type: 'qemu', vmid: 101 }, { type: 'lxc', vmid: 102 }, { type: 'storage', storage: 'x' }] })

    const res = await vdcBackupQuotaRefusal('t-a', 'conn-1', CONN, 3)

    expect(pveFetchMock).toHaveBeenCalledWith(CONN, '/pools/vdc-t-a')
    expect(res?.status).toBe(409)
    expect(await res?.json()).toEqual({ error: 'Quota exceeded', violations: ['Backups: 5/7 used, +3 requested exceeds quota'] })
  })

  it('does not meter a backup sent to a storage that is not a backup server of the vDC', async () => {
    resolveMock.mockResolvedValue(vdc(1))

    expect(await vdcBackupQuotaRefusal('t-a', 'conn-1', CONN, 3, 'ceph')).toBeNull()
    expect(pveStorageFindManyMock.mock.calls[0][0].where).toEqual({ pveConnectionId: 'conn-1', vdcPbsNamespace: { vdcId: 'vdc-1' } })
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('meters a backup sent to the backup storage of the vDC', async () => {
    resolveMock.mockResolvedValue(vdc(7))
    pveFetchMock.mockResolvedValue({ members: [{ type: 'qemu', vmid: 101 }, { type: 'lxc', vmid: 102 }] })

    expect((await vdcBackupQuotaRefusal('t-a', 'conn-1', CONN, 3, 'pbs-t-a'))?.status).toBe(409)
  })

  it('is null when the request fits', async () => {
    resolveMock.mockResolvedValue(vdc(7))
    pveFetchMock.mockResolvedValue({ members: [{ type: 'qemu', vmid: 101 }, { type: 'qemu', vmid: 102 }] })

    expect(await vdcBackupQuotaRefusal('t-a', 'conn-1', CONN, 2)).toBeNull()
  })

  it('answers 503 VDC_QUOTA_UNVERIFIABLE when the pool cannot be read', async () => {
    resolveMock.mockResolvedValue(vdc(7))
    pveFetchMock.mockRejectedValue(new Error('timeout'))

    const res = await vdcBackupQuotaRefusal('t-a', 'conn-1', CONN, 1)

    expect(res?.status).toBe(503)
    expect((await res?.json()).code).toBe('VDC_QUOTA_UNVERIFIABLE')
  })

  it('reads nothing when the vDC has no backup limit', async () => {
    resolveMock.mockResolvedValue(vdc(null))

    expect(await vdcBackupQuotaRefusal('t-a', 'conn-1', CONN, 4)).toBeNull()
    expect(pveFetchMock).not.toHaveBeenCalled()
  })
})
