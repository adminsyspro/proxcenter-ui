/**
 * Load history of the VDI desktops: the Proxmox RRD of every desktop of the
 * caller's tenant, summed per timestamp. rrdOf is injected: no PVE is read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest } from '@/__tests__/setup/prisma-test'
import { desktop, guests, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/vdi/reconcilerRuntime', () => ({ readGuests: async () => guests }))

const { vdiLoadHistory, resetVdiLoadCache } = await import('./loadHistory')

const GiB = 1024 ** 3

beforeEach(async () => {
  resetVdiLoadCache()
  await resetVdi()
  await pool({ id: 'p1' })
  await desktop('d1', 28601)
  await desktop('d2', 28602)
})

describe('vdiLoadHistory', () => {
  it('reads a desktop on the node the inventory says, and on the recorded one when the guest is absent', async () => {
    guests.set(28601, { node: 'pve2', status: 'running', template: false, type: 'qemu', pool: null })
    guests.delete(28602)
    try {
      const rrdOf = vi.fn(async () => [])
      await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
      expect(rrdOf).toHaveBeenCalledWith('c1', 'pve2', 28601, 'hour')
      expect(rrdOf).toHaveBeenCalledWith('c1', 'pve1', 28602, 'hour')
    } finally {
      guests.delete(28601)
    }
  })

  it('sums cpu x maxcpu and mem of the desktops at each timestamp', async () => {
    const rrdOf = vi.fn(async (_c: string, _n: string, vmid: number) => vmid === 28601
      ? [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }, { time: 160, cpu: 0, maxcpu: 2, mem: GiB }]
      : [{ time: 100, cpu: 0.25, maxcpu: 4, mem: 2 * GiB }, { time: 160, cpu: 0.25, maxcpu: 4, mem: 2 * GiB }])
    const r = await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
    expect(r).toEqual({ timeframe: 'hour', desktops: 2, missing: 0, points: [{ time: 100, vcpu: 2, memBytes: 3 * GiB }, { time: 160, vcpu: 1, memBytes: 3 * GiB }] })
    expect(rrdOf).toHaveBeenCalledWith('c1', 'pve1', 28601, 'hour')
  })

  it('ignores the empty points of a desktop (a VM that was off)', async () => {
    const rrdOf = async (_c: string, _n: string, vmid: number) => vmid === 28601
      ? [{ time: 100 }, { time: 160, cpu: 1, maxcpu: 2, mem: GiB }]
      : [{ time: 160, cpu: 0.5, maxcpu: 2, mem: GiB }]
    const r = await vdiLoadHistory({ tenantId: 'default' }, 'day', { rrdOf })
    expect(r.points).toEqual([{ time: 160, vcpu: 3, memBytes: 2 * GiB }])
  })

  it('skips a desktop whose read fails and counts it as missing', async () => {
    const rrdOf = async (_c: string, _n: string, vmid: number) => {
      if (vmid === 28602) throw new Error('boom')
      return [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }]
    }
    const r = await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
    expect(r).toMatchObject({ desktops: 2, missing: 1, points: [{ time: 100, vcpu: 1, memBytes: GiB }] })
  })

  it('never reads a desktop of another tenant', async () => {
    await pool({ id: 'p3', tenantId: 'msp', name: 'msp-pool' })
    await prismaTest.vdiDesktop.create({ data: { id: 'dm', poolId: 'p3', vmid: 28699, node: 'pve1', name: 'msp-1', state: 'ready' } })
    const rrdOf = vi.fn(async (_c: string, _n: string, _v: number) => [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }])
    await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
    expect(rrdOf.mock.calls.map(c => c[2]).sort()).toEqual([28601, 28602])
    resetVdiLoadCache()
    const msp = await vdiLoadHistory({ tenantId: 'msp' }, 'hour', { rrdOf })
    expect(msp.desktops).toBe(1)
    expect(rrdOf.mock.calls.map(c => c[2])).toContain(28699)
  })

  it('answers twice from one series of reads within two minutes, per tenant and timeframe', async () => {
    const rrdOf = vi.fn(async () => [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }])
    await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
    await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
    expect(rrdOf).toHaveBeenCalledTimes(2)
    await vdiLoadHistory({ tenantId: 'default' }, 'day', { rrdOf })
    expect(rrdOf).toHaveBeenCalledTimes(4)
  })

  it('reads at most 6 desktops at once per connection', async () => {
    for (let i = 3; i <= 20; i++) await desktop(`d${i}`, 28600 + i)
    let live = 0
    let peak = 0
    const rrdOf = async () => {
      live++; peak = Math.max(peak, live)
      await new Promise(r => setTimeout(r, 5))
      live--
      return [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }]
    }
    const r = await vdiLoadHistory({ tenantId: 'default' }, 'week', { rrdOf })
    expect(r.desktops).toBe(20)
    expect(peak).toBe(6)
  })

  it('never has more than 6 reads in flight on a connection, even with two concurrent calls', async () => {
    for (let i = 3; i <= 20; i++) await desktop(`d${i}`, 28600 + i)
    await pool({ id: 'p4', tenantId: 'msp', name: 'msp-pool' })
    for (let i = 0; i < 10; i++) await prismaTest.vdiDesktop.create({ data: { id: `m${i}`, poolId: 'p4', vmid: 28700 + i, node: 'pve1', name: `msp-${i}`, state: 'ready' } })
    let live = 0
    let peak = 0
    const rrdOf = async () => {
      live++; peak = Math.max(peak, live)
      await new Promise(r => setTimeout(r, 5))
      live--
      return [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }]
    }
    const [a, b] = await Promise.all([
      vdiLoadHistory({ tenantId: 'default' }, 'week', { rrdOf }),
      vdiLoadHistory({ tenantId: 'msp' }, 'week', { rrdOf }),
    ])
    expect(a.desktops).toBe(20)
    expect(b.desktops).toBe(10)
    expect(peak).toBe(6)
  })

  it('reads only the desktops that are ready, assigned or in use', async () => {
    for (const [id, vmid, state] of [['e1', 28801, 'error'], ['e2', 28802, 'deleting'], ['e3', 28803, 'provisioning'], ['e4', 28804, 'assigned'], ['e5', 28805, 'in_use']] as const) {
      await prismaTest.vdiDesktop.create({ data: { id, poolId: 'p1', vmid, node: 'pve1', name: id, state } })
    }
    const rrdOf = vi.fn(async (_c: string, _n: string, _v: number) => [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }])
    const r = await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
    expect(rrdOf.mock.calls.map(c => c[2]).sort()).toEqual([28601, 28602, 28804, 28805])
    expect(r).toMatchObject({ desktops: 4, missing: 0 })
  })

  it('starts the two minutes of the cache when the computation ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-06T10:00:00Z'))
      const rrdOf = vi.fn(async () => {
        await new Promise(r => setTimeout(r, 5))
        vi.setSystemTime(new Date('2026-12-06T10:03:00Z'))
        return [{ time: 100, cpu: 0.5, maxcpu: 2, mem: GiB }]
      })
      await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
      const calls = rrdOf.mock.calls.length
      // Started 3 minutes ago but finished just now: still served from the cache.
      await vdiLoadHistory({ tenantId: 'default' }, 'hour', { rrdOf })
      expect(rrdOf).toHaveBeenCalledTimes(calls)
    } finally {
      vi.useRealTimers()
    }
  })
})
