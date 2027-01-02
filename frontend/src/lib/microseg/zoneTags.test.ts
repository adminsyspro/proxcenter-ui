import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ tenantId: 'tenant-1', infra: { kind: 'iaas' } as any, query: vi.fn(), pve: vi.fn(), wait: vi.fn(), after: [] as Array<() => Promise<void>> }))
vi.mock('next/server', async io => ({ ...(await io<typeof import('next/server')>()), after: (fn: () => Promise<void>) => { h.after.push(fn) } }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: async () => h.tenantId, DEFAULT_TENANT_ID: 'default' }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: async () => h.infra }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { $queryRaw: (...a: unknown[]) => h.query(...a) } }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => h.pve(...a) }))
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: (...a: unknown[]) => h.wait(...a) }))

import { guestZoneTags, keepZoneTags, reservedZonePrefix, resetZoneTagHolds, sameTags, zoneTagsHeld, zoneTagsHold } from './zoneTags'

const tables = { policies: true, links: true }

beforeEach(() => {
  h.tenantId = 'tenant-1'
  h.infra = { kind: 'iaas' }
  h.after.length = 0
  h.query.mockReset().mockResolvedValueOnce([tables]).mockResolvedValueOnce([{ used: true, prefix: 'zone-' }])
  h.pve.mockReset()
  h.wait.mockReset().mockResolvedValue(undefined)
  resetZoneTagHolds()
})

describe('reservedZonePrefix', () => {
  it('is the prefix of the policy of the cluster for a vDC tenant', async () => {
    h.query.mockReset().mockResolvedValueOnce([tables]).mockResolvedValueOnce([{ used: true, prefix: 'seg.' }])
    expect(await reservedZonePrefix('c1')).toBe('seg.')
  })

  it('is the default one on a cluster without a policy, once the installation has one', async () => {
    h.query.mockReset().mockResolvedValueOnce([tables]).mockResolvedValueOnce([{ used: true, prefix: null }])
    expect(await reservedZonePrefix('c1')).toBe('zone-')
  })

  it('reserves nothing on an installation without micro-segmentation', async () => {
    h.query.mockReset().mockResolvedValueOnce([{ policies: false, links: false }])
    expect(await reservedZonePrefix('c1')).toBeNull()
    h.query.mockReset().mockResolvedValueOnce([tables]).mockResolvedValueOnce([{ used: false, prefix: null }])
    expect(await reservedZonePrefix('c1')).toBeNull()
  })

  it('reserves nothing to the provider, nor to an MSP tenant on its own cluster', async () => {
    h.tenantId = 'default'
    expect(await reservedZonePrefix('c1')).toBeNull()
    h.tenantId = 'msp-1'
    h.infra = { kind: 'msp', connectionIds: new Set(['c1']) }
    expect(await reservedZonePrefix('c1')).toBeNull()
    expect(h.query).not.toHaveBeenCalled()
    expect(await reservedZonePrefix('c2')).toBe('zone-')
  })

  it('never answers "nothing" when the policy cannot be read', async () => {
    h.query.mockReset().mockRejectedValue(new Error('db down'))
    await expect(reservedZonePrefix('c1')).rejects.toThrow('db down')
  })
})

describe('sameTags', () => {
  it('goes by the set, not the order', () => {
    expect(sameTags(['a', 'b'], ['b', 'a'])).toBe(true)
    expect(sameTags(['a'], ['a', 'b'])).toBe(false)
    expect(sameTags(['a'], [])).toBe(false)
  })
})

describe('keepZoneTags', () => {
  const keep = (over: object = {}) => ({
    conn: {} as any, connectionId: 'c1', vmid: 101, taskNode: 'pve1', configPath: '/nodes/pve1/qemu/101/config', prefix: 'zone-', tags: ['zone-web'], ...over,
  })
  const written = () => h.pve.mock.calls.filter(c => c[2]?.method === 'PUT').map(c => Object.fromEntries(new URLSearchParams(c[2].body)))

  it('puts the zone back once the task ended, and leaves the other tags', async () => {
    h.pve.mockImplementation(async (_c, _p, o) => (o ? null : { tags: 'prod;zone-db', digest: 'd1' }))
    expect(await keepZoneTags(keep(), async () => 'UPID:1')).toBe('UPID:1')
    expect(zoneTagsHeld('c1', '101')).toBe(true)
    expect(written()).toEqual([])
    await h.after[0]()
    expect(h.wait).toHaveBeenCalledWith({}, 'pve1', 'UPID:1', expect.anything())
    expect(written()).toEqual([{ tags: 'prod;zone-web', digest: 'd1' }])
    expect(zoneTagsHeld('c1', 101)).toBe(false)
  })

  it('deletes the key when no tag is left', async () => {
    h.pve.mockImplementation(async (_c, _p, o) => (o ? null : { tags: 'zone-db' }))
    await keepZoneTags(keep({ tags: [] }), async () => 'UPID:1')
    await h.after[0]()
    expect(written()).toEqual([{ delete: 'tags' }])
  })

  it('tries again while the guest is locked', async () => {
    vi.useFakeTimers()
    try {
      let lock: string | undefined = 'backup'
      h.pve.mockImplementation(async (_c, _p, o) => (o ? null : { tags: 'zone-db', lock }))
      await keepZoneTags(keep(), async () => 'UPID:1')
      const done = h.after[0]()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(written()).toEqual([])
      expect(zoneTagsHeld('c1', 101)).toBe(true)
      lock = undefined
      await vi.advanceTimersByTimeAsync(60_000)
      await done
      expect(written()).toEqual([{ tags: 'zone-web' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a second operation meanwhile goes by the zone kept, not by the one the guest shows', async () => {
    await keepZoneTags(keep(), async () => 'UPID:1')
    expect(guestZoneTags('c1', 101, 'zone-', 'zone-db')).toEqual(['zone-web'])
    expect(guestZoneTags('c1', 102, 'zone-', 'a;zone-db')).toEqual(['zone-db'])

    const held = zoneTagsHold('c1', 101)
    resetZoneTagHolds()
    expect(guestZoneTags('c1', 101, 'zone-', 'zone-db', held)).toEqual(['zone-web'])
  })

  it('holds nothing once Proxmox refused, and still corrects when it did not answer', async () => {
    await expect(keepZoneTags(keep(), async () => { throw Object.assign(new Error('no'), { statusCode: 400 }) })).rejects.toThrow('no')
    expect(h.after).toHaveLength(0)
    expect(zoneTagsHeld('c1', 101)).toBe(false)

    h.pve.mockImplementation(async (_c, _p, o) => (o ? null : { tags: 'zone-db' }))
    await expect(keepZoneTags(keep(), async () => { throw new Error('timeout') })).rejects.toThrow('timeout')
    await h.after[0]()
    expect(written()).toEqual([{ tags: 'zone-web' }])
  })

  it('stops when the guest does not exist', async () => {
    h.pve.mockRejectedValue(new Error("Configuration file 'nodes/pve1/qemu-server/101.conf' does not exist"))
    await keepZoneTags(keep(), async () => 'UPID:1')
    await h.after[0]()
    expect(zoneTagsHeld('c1', 101)).toBe(false)
  })
})
