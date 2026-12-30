import { beforeEach, describe, expect, it, vi } from 'vitest'

const { pveFetchMock, vdcFindManyMock, connFindManyMock, getConnectionByIdMock } = vi.hoisted(() => ({
  pveFetchMock: vi.fn(),
  vdcFindManyMock: vi.fn(),
  connFindManyMock: vi.fn(),
  getConnectionByIdMock: vi.fn(),
}))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: any[]) => pveFetchMock(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: any[]) => getConnectionByIdMock(...a) }))
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    vdc: { findMany: (...a: any[]) => vdcFindManyMock(...a) },
    connection: { findMany: (...a: any[]) => connFindManyMock(...a) },
  },
}))

import { limitOpenNics, listOpenNics } from './openNics'

const VDC = {
  id: 'vdc-1', name: 'ACME', connectionId: 'c1', pvePoolName: 'acme',
  tenant: { name: 'Acme Inc' }, vnets: [{ pveName: 'vnetacme' }],
}
let configs: Record<string, any>
let resources: any[]
const puts = () => pveFetchMock.mock.calls.filter(c => c[2]?.method === 'PUT')

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vdcFindManyMock.mockReset().mockResolvedValue([VDC])
  connFindManyMock.mockReset().mockResolvedValue([{ id: 'c1', name: 'paris', tenantId: 'default' }])
  getConnectionByIdMock.mockReset().mockImplementation(async (id: string) => ({ id }))
  resources = [
    { vmid: 101, type: 'qemu', node: 'pve1', name: 'web', pool: 'acme' },
    { vmid: 102, type: 'lxc', node: 'pve1', name: 'dns', pool: 'acme' },
    { vmid: 900, type: 'qemu', node: 'pve1', name: 'provider', pool: 'other' },
    { vmid: 901, type: 'qemu', node: 'pve1', name: 'nopool' },
  ]
  configs = {
    '/nodes/pve1/qemu/101/config': {
      digest: 'd101',
      net0: 'virtio=AA:BB:CC:00:00:01,bridge=vmbr0',
      net1: 'virtio=AA:BB:CC:00:00:02,bridge=vmbr1',
      net2: 'virtio=AA:BB:CC:00:00:03,bridge=vnetacme',
      net3: 'virtio=AA:BB:CC:00:00:04,bridge=vmbr0,tag=150',
    },
    '/nodes/pve1/lxc/102/config': { digest: 'd102', net0: 'name=eth0,bridge=vmbr0' },
  }
  pveFetchMock.mockReset().mockImplementation(async (_c: any, path: string, opts?: any) => {
    if (opts?.method === 'PUT') return null
    if (path === '/cluster/resources?type=vm') return resources
    if (path === '/nodes/pve1/network') {
      return [{ iface: 'vmbr0', type: 'bridge', bridge_vlan_aware: 1 }, { iface: 'vmbr1', type: 'bridge' }]
    }
    if (path === '/cluster/sdn/vnets') return [{ vnet: 'vnetacme' }, { vnet: 'vplain' }, { vnet: 'vtrunk', vlanaware: 1 }]
    if (path.endsWith('/pending')) {
      const config = configs[path.replace(/pending$/, 'config')]
      if (config) return Object.entries(config).map(([key, value]) => ({ key, ...(typeof value === 'object' ? value : { value }) }))
    }
    throw new Error(`unexpected ${path}`)
  })
})

describe('listOpenNics', () => {
  it('lists the NICs of vDC guests that name no VLAN, and which ones can be limited', async () => {
    const { nics, unread } = await listOpenNics()

    expect(unread).toEqual([])
    expect(nics).toEqual([
      expect.objectContaining({ vdcName: 'ACME', tenantName: 'Acme Inc', connectionId: 'c1', vmid: 101, guestName: 'web', nic: 'net0', bridge: 'vmbr0', fixable: true }),
      expect.objectContaining({ vmid: 101, nic: 'net1', bridge: 'vmbr1', fixable: false }),
      expect.objectContaining({ vmid: 102, guestName: 'dns', nic: 'net0', bridge: 'vmbr0', fixable: true }),
    ])
  })

  it('passes over a provider VNet, which only carries its own segment, unless it lets VLANs through', async () => {
    configs['/nodes/pve1/lxc/102/config'] = { net0: 'name=eth0,bridge=vplain', net1: 'name=eth1,bridge=vtrunk' }

    const { nics } = await listOpenNics()

    expect(nics.filter(n => n.vmid === 102)).toEqual([expect.objectContaining({ nic: 'net1', bridge: 'vtrunk', fixable: true })])
  })

  it('passes over a disconnected NIC: a tenant that reconnects it gets it limited', async () => {
    configs['/nodes/pve1/lxc/102/config'] = { net0: 'name=eth0,bridge=vmbr0,link_down=1' }

    expect((await listOpenNics()).nics.filter(n => n.vmid === 102)).toEqual([])
  })

  it('lists a running NIC whose correction waits for a restart, with nothing left to change', async () => {
    configs['/nodes/pve1/qemu/101/config'] = {
      net0: { value: 'virtio=AA:BB:CC:00:00:01,bridge=vmbr0', pending: 'virtio=AA:BB:CC:00:00:09,bridge=vmbr0,tag=1' },
      net1: { value: 'virtio=AA:BB:CC:00:00:02,bridge=vmbr0', delete: 1 },
      net2: { pending: 'virtio=AA:BB:CC:00:00:03,bridge=vmbr0' },
    }

    resources[0].status = 'stopped' // the listing lags behind a start

    expect((await listOpenNics()).nics.filter(n => n.vmid === 101)).toEqual([
      expect.objectContaining({ nic: 'net0', bridge: 'vmbr0', fixable: false, restart: true }),
      expect.objectContaining({ nic: 'net1', fixable: false, restart: true }),
      expect.objectContaining({ nic: 'net2', fixable: true, restart: false }),
    ])
  })

  it('reads the guests of vDCs only, and each node once', async () => {
    await listOpenNics()

    const paths = pveFetchMock.mock.calls.map(c => c[1])
    expect(paths.filter(p => p.includes('/900/') || p.includes('/901/'))).toEqual([])
    expect(paths.filter(p => p === '/nodes/pve1/network')).toHaveLength(1)
  })

  it('names the cluster and the guest it could not read instead of passing them over', async () => {
    vdcFindManyMock.mockResolvedValue([VDC, { ...VDC, id: 'vdc-2', connectionId: 'c2' }])
    connFindManyMock.mockResolvedValue([
      { id: 'c1', name: 'paris', tenantId: 'default' }, { id: 'c2', name: 'lyon', tenantId: 'default' },
    ])
    getConnectionByIdMock.mockImplementation(async (id: string) => {
      if (id === 'c2') throw new Error('timeout')
      return { id }
    })
    delete configs['/nodes/pve1/lxc/102/config']

    const { nics, unread } = await listOpenNics()

    expect(nics.map(n => n.vmid)).toEqual([101, 101])
    expect(unread).toEqual(['dns (102)', 'lyon'])
  })

  it('does not call a NIC limitable when the node bridges cannot be read', async () => {
    const answer = pveFetchMock.getMockImplementation()!
    pveFetchMock.mockImplementation(async (c: any, path: string, opts?: any) => {
      if (path === '/nodes/pve1/network') throw new Error('down')
      return answer(c, path, opts)
    })

    const { nics, unread } = await listOpenNics()

    expect(nics).toEqual([])
    expect(unread).toEqual(['dns (102)', 'web (101)'])
  })
})

describe('limitOpenNics', () => {
  it('writes the chosen NICs only, on the config just read', async () => {
    const result = await limitOpenNics([{ connectionId: 'c1', vmid: 101, nic: 'net0' }])

    expect(result).toEqual({ limited: 1, failed: [] })
    expect(puts()).toHaveLength(1)
    expect(puts()[0][1]).toBe('/nodes/pve1/qemu/101/config')
    expect(Object.fromEntries(new URLSearchParams(puts()[0][2].body))).toEqual({
      net0: 'virtio=AA:BB:CC:00:00:01,bridge=vmbr0,tag=1', digest: 'd101',
    })
  })

  it('writes nothing on a guest outside the vDCs, nor on a bridge that is not VLAN-aware', async () => {
    const result = await limitOpenNics([
      { connectionId: 'c1', vmid: 900, nic: 'net0' },
      { connectionId: 'c1', vmid: 101, nic: 'net1' },
      { connectionId: 'c9', vmid: 101, nic: 'net0' },
    ])

    expect(result).toEqual({ limited: 0, failed: [] })
    expect(puts()).toEqual([])
  })

  it('names the guests Proxmox refused and goes on with the others', async () => {
    const answer = pveFetchMock.getMockImplementation()!
    pveFetchMock.mockImplementation(async (c: any, path: string, opts?: any) => {
      if (opts?.method === 'PUT' && path.includes('/101/')) throw new Error('VM is locked (backup)')
      return answer(c, path, opts)
    })

    const result = await limitOpenNics([
      { connectionId: 'c1', vmid: 101, nic: 'net0' }, { connectionId: 'c1', vmid: 102, nic: 'net0' },
    ])

    expect(result).toEqual({ limited: 1, failed: ['web (101)'] })
  })
})
