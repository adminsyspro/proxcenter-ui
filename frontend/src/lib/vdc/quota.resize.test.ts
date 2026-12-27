// A guest already in the pool that grows: the pool figures lag behind its
// config (PVE refreshes them from time to time, and only at the next start for
// a running guest), so the quota counts what the config of each guest asks for,
// and a change is reserved while it is written.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn() }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findUnique: vi.fn() } } }))

import { getConnectionById } from '@/lib/connections/getConnection'
import { resetGuestDiskTotals } from '@/lib/inventory/guestDiskTotals'
import { prisma } from '@/lib/db/prisma'
import { pveFetch } from '@/lib/proxmox/client'

import { checkAndReserveVdcQuota, checkVdcQuota } from './quota'
import { resetVdcQuotaPending } from './quotaPending'

const M = 1024 ** 2
const POOL = 'pool-a'
let configs: Record<string, Record<string, unknown>>
/** What a running guest keeps until its next start, `configs` being what it is set to. */
let running: Record<string, Record<string, unknown>>
let members: any[]

const quota = (over: Partial<Record<'maxVcpus' | 'maxRamMb' | 'maxStorageMb' | 'maxVms', number>>) => ({
  maxVcpus: null, maxRamMb: null, maxStorageMb: null, maxVms: null, maxSnapshots: null, maxBackups: null, ...over,
})
const RAM = quota({ maxRamMb: 16384 })
/** Raises a guest as the config route does: check, write, release. */
const raise = async (vmid: string, memory: number, q = RAM) => {
  const r = await checkAndReserveVdcQuota('c1', POOL, q, { type: 'config', target: { vcpus: 1, ramMb: memory } }, undefined, 'pve1', vmid)
  if (r.allowed) configs[vmid] = { ...configs[vmid], memory: String(memory) }
  r.release()
  return r.allowed
}

beforeEach(() => {
  resetVdcQuotaPending()
  resetGuestDiskTotals()
  configs = Object.fromEntries(['1', '2', '3', '4'].map(id => [id, { memory: '256', cores: 1, scsi0: `ceph:vm-${id}-disk-0,size=1G` }]))
  running = {}
  members = ['1', '2', '3', '4'].map(id => ({ type: 'qemu', vmid: Number(id), node: 'pve1', maxcpu: 1, maxmem: 256 * M }))
  vi.mocked(prisma.connection.findUnique).mockReset().mockResolvedValue({ tenantId: 't1' } as any)
  vi.mocked(getConnectionById).mockReset().mockResolvedValue({ id: 'c1' } as any)
  vi.mocked(pveFetch).mockReset().mockImplementation(async (_c: any, path: any) => {
    if (path === `/pools/${POOL}`) return { members }
    const vmid = /^\/nodes\/pve1\/(?:qemu|lxc)\/(\d+)\/config$/.exec(path)?.[1]
    if (vmid && configs[vmid]) return configs[vmid]
    const asked = /^\/nodes\/pve1\/(?:qemu|lxc)\/(\d+)\/pending$/.exec(path)?.[1]
    if (asked && configs[asked]) {
      const [now, next] = [running[asked] ?? configs[asked], configs[asked]]
      return [...new Set([...Object.keys(now), ...Object.keys(next)])].map(key => ({
        key, value: now[key], ...(key in next ? (next[key] === now[key] ? {} : { pending: next[key] }) : { delete: 1 }),
      }))
    }
    throw new Error(`unexpected ${path}`)
  })
})

describe('the quota of a guest that grows', () => {
  it('counts the raises written one after the other, before the pool shows them', async () => {
    expect([await raise('1', 9000), await raise('2', 9000), await raise('3', 9000)]).toEqual([true, false, false])
  })

  it('admits one of two raises sent together', async () => {
    const both = await Promise.all(['1', '2'].map(vmid =>
      checkAndReserveVdcQuota('c1', POOL, RAM, { type: 'config', target: { vcpus: 1, ramMb: 9000 } }, undefined, 'pve1', vmid)))
    expect(both.map(r => r.allowed)).toEqual([true, false])
  })

  it('keeps the whole size of a guest raised again before the pool showed it lowered', async () => {
    members[0].maxmem = 9000 * M
    const first = await checkAndReserveVdcQuota('c1', POOL, RAM, { type: 'config', target: { vcpus: 1, ramMb: 9000 } }, undefined, 'pve1', '1')
    expect(first.allowed).toBe(true)
    // The pool now shows the lower size, the raise is not written yet.
    members[0].maxmem = 256 * M
    expect(await raise('2', 9000)).toBe(false)
    first.release()
    expect(await raise('2', 9000)).toBe(true)
  })

  it('counts a raise that waits for the next start of a running guest', async () => {
    configs['1'].memory = '9000'
    members[0].status = 'running'
    const create = await checkVdcQuota('c1', POOL, RAM, { type: 'create', addVcpus: 1, addRamMb: 9000, addVms: 1 })
    expect(create).toMatchObject({ allowed: false, currentUsage: { ramMb: 9000 + 3 * 256 } })
  })

  it('counts a guest once when it is raised again, and gives back what it gives up', async () => {
    expect([await raise('1', 9000), await raise('1', 15000), await raise('1', 16000)]).toEqual([true, true, false])
    expect([await raise('1', 256), await raise('2', 15000)]).toEqual([true, true])
  })

  it('counts what a guest still runs with after a lower value was written', async () => {
    members[0].maxmem = 9000 * M
    expect([await raise('1', 256), await raise('2', 9000)]).toEqual([true, false])
  })

  it('counts a running guest at the size it keeps until its next start, before the pool shows it', async () => {
    running['1'] = { ...configs['1'], memory: '9000', cores: 6 }
    configs['1'] = { ...configs['1'], memory: '256', cores: 6, vcpus: 1 }
    expect(await raise('2', 9000)).toBe(false)
    const r = await checkVdcQuota('c1', POOL, quota({ maxVcpus: 12 }), { type: 'create', addVcpus: 4 })
    expect(r).toMatchObject({ allowed: false, currentUsage: { vcpus: 9 } })
  })

  it('leaves a guest free to change without growing when the vDC is over its quota', async () => {
    configs['1'].memory = '20000'
    expect([await raise('1', 20000), await raise('1', 10000), await raise('2', 300)]).toEqual([true, true, true])
    configs['3'].memory = '20000'
    expect(await raise('2', 400)).toBe(false)
  })

  it('counts vCPUs the same way', async () => {
    configs['1'] = { ...configs['1'], cores: 4, sockets: 2 }
    const q = quota({ maxVcpus: 12 })
    const r = await checkAndReserveVdcQuota('c1', POOL, q, { type: 'config', target: { vcpus: 2, ramMb: 256 } }, undefined, 'pve1', '2')
    expect(r).toMatchObject({ allowed: true, currentUsage: { vcpus: 11 } })
    expect((await checkVdcQuota('c1', POOL, q, { type: 'create', addVcpus: 1 })).allowed).toBe(false)
  })

  it('keeps the pool figure of a guest whose config is not read or not understood', async () => {
    members[0].maxmem = 1024 * M
    members[1].maxmem = 1024 * M
    delete configs['1']
    configs['2'].memory = 'odd'
    expect((await checkVdcQuota('c1', POOL, RAM, { type: 'create', addRamMb: 1 })).currentUsage.ramMb).toBe(2048 + 512)
  })

  it('reserves the storage a disk is about to gain, on top of the guest', async () => {
    const q = quota({ maxStorageMb: 10 * 1024 })
    const grow = () => checkAndReserveVdcQuota('c1', POOL, q, { type: 'resize', addStorageMb: 4096 }, undefined, 'pve1', '1')
    expect((await Promise.all([grow(), grow()])).map(r => r.allowed)).toEqual([true, false])
  })

  it('reserves the storage of a restored guest on top of the one it replaces', async () => {
    const q = quota({ maxStorageMb: 10 * 1024, maxRamMb: 99999 })
    const over = () => checkAndReserveVdcQuota('c1', POOL, q, { type: 'config', target: { vcpus: 1, ramMb: 256 }, addStorageMb: 4096 }, undefined, 'pve1', '1')
    expect((await Promise.all([over(), over()])).map(r => r.allowed)).toEqual([true, false])
  })

  it('reads no guest config when neither vCPUs nor RAM are limited or asked for', async () => {
    await checkVdcQuota('c1', POOL, quota({ maxVms: 9 }), { type: 'create', addVcpus: 1, addRamMb: 1, addVms: 1 })
    await checkVdcQuota('c1', POOL, RAM, { type: 'snapshot', addSnapshots: 1 })
    expect(vi.mocked(pveFetch).mock.calls.filter(c => /\/(config|pending)$/.test(String(c[1])))).toEqual([])
  })
})
