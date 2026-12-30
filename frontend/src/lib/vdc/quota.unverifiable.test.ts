// A quota that cannot be verified refuses the operation (spec lot 5): an
// unreadable or missing pool used to count as zero usage and let everything
// through.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn() }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findUnique: vi.fn() } } }))

import { getConnectionById } from '@/lib/connections/getConnection'
import { prisma } from '@/lib/db/prisma'
import { pveFetch } from '@/lib/proxmox/client'

import { checkAndReserveVdcQuota, checkVdcQuota, QuotaUnverifiableError } from './quota'
import { pendingVdcQuota } from './quotaPending'

const pveFetchMock = vi.mocked(pveFetch)
const POOL = 'vdc-acme-paris'
const CONN = 'conn-1'
const QUOTA = { maxVcpus: 8, maxRamMb: null, maxStorageMb: null, maxVms: null, maxSnapshots: 10, maxBackups: null }

let poolAnswer: unknown = { members: [{ type: 'qemu', vmid: 100, node: 'pve1', maxcpu: 2 }] }
let snapshotAnswer: unknown = [{ name: 'a' }, { name: 'current' }]

beforeEach(() => {
  poolAnswer = { members: [{ type: 'qemu', vmid: 100, node: 'pve1', maxcpu: 2 }] }
  snapshotAnswer = [{ name: 'a' }, { name: 'current' }]
  vi.mocked(prisma.connection.findUnique).mockReset().mockResolvedValue({ tenantId: 'default' } as any)
  vi.mocked(getConnectionById).mockReset().mockResolvedValue({ id: CONN } as any)
  pveFetchMock.mockReset().mockImplementation(async (_c: unknown, path: string) => {
    if (path === `/pools/${POOL}`) {
      if (poolAnswer instanceof Error) throw poolAnswer
      return poolAnswer
    }
    if (path.endsWith('/snapshot')) {
      if (snapshotAnswer instanceof Error) throw snapshotAnswer
      return snapshotAnswer
    }
    return []
  })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

describe('checkVdcQuota: a quota that cannot be verified refuses', () => {
  it('rejects when the pool cannot be read', async () => {
    poolAnswer = new Error('connect ETIMEDOUT 10.42.0.101:8006')

    await expect(checkVdcQuota(CONN, POOL, QUOTA, { type: 'create', addVcpus: 1 })).rejects.toBeInstanceOf(QuotaUnverifiableError)
  })

  it('rejects when Proxmox answers that the pool does not exist', async () => {
    poolAnswer = Object.assign(new Error('PVE 404: pool \'vdc-acme-paris\' does not exist'), { status: 404 })

    await expect(checkVdcQuota(CONN, POOL, QUOTA, { type: 'create', addVcpus: 1 })).rejects.toBeInstanceOf(QuotaUnverifiableError)
  })

  it('names neither the pool nor the Proxmox message in the error', async () => {
    poolAnswer = new Error('connect ETIMEDOUT 10.42.0.101:8006')

    const err = await checkVdcQuota(CONN, POOL, QUOTA, { type: 'create', addVcpus: 1 }).catch((e: Error) => e)

    expect(err).toBeInstanceOf(QuotaUnverifiableError)
    expect((err as QuotaUnverifiableError).code).toBe('VDC_QUOTA_UNVERIFIABLE')
    expect((err as Error).message).not.toContain('vdc-')
    expect((err as Error).message).not.toContain('10.42')
  })

  it('still allows without reading the pool when no quota and no policy apply', async () => {
    poolAnswer = new Error('unreachable')

    const res = await checkVdcQuota(CONN, POOL, null, { type: 'create', addVcpus: 1 })

    expect(res.allowed).toBe(true)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('counts a guest whose snapshots cannot be listed as zero instead of refusing', async () => {
    snapshotAnswer = new Error('node pve1 offline')

    const res = await checkVdcQuota(CONN, POOL, QUOTA, { type: 'snapshot', addSnapshots: 1 })

    expect(res.allowed).toBe(true)
    expect(res.currentUsage.snapshots).toBe(0)
  })

  it('checkAndReserveVdcQuota propagates the refusal and reserves nothing', async () => {
    poolAnswer = new Error('unreachable')

    await expect(
      checkAndReserveVdcQuota(CONN, POOL, QUOTA, { type: 'create', addVcpus: 1, addVms: 1 }, undefined, 'pve1', '123'),
    ).rejects.toBeInstanceOf(QuotaUnverifiableError)
    expect(pendingVdcQuota(CONN, POOL)).toEqual([])
  })
})
