import { beforeEach, describe, expect, it, vi } from 'vitest'

// What Proxmox holds for a vDC follows a node that joins the cluster: the
// peers of its VXLAN zone and the node list of its backup storage.
const { prismaMock, pveFetchMock, memberPeersMock } = vi.hoisted(() => ({
  prismaMock: {
    vdc: { findMany: vi.fn() },
    vdcPbsPveStorage: { findMany: vi.fn() },
  } as any,
  pveFetchMock: vi.fn(),
  memberPeersMock: vi.fn(),
}))

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaMock }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))
vi.mock('./stretchPeers', () => ({
  connectionOf: async () => ({ baseUrl: 'https://pve', id: 'c1' }),
  memberPeersForVdc: (...a: unknown[]) => memberPeersMock(...a),
  withMemberPeers: (zone: { peers: string[]; mtu: number | null }, extra: string[]) => ({ peers: [...new Set([...zone.peers, ...extra])], mtu: zone.mtu }),
}))

import { CLUSTER_GROWTH_MAX_ATTEMPTS, CLUSTER_GROWTH_RUN_TIMEOUT_MS, followClusterGrowth, noteClusterNodeSync, resetClusterGrowthState } from './clusterGrowth'

const vdcRow = (over: Record<string, unknown> = {}) => ({
  id: 'v1', connectionId: 'c1', sdnZoneName: 'zfoo', slug: 'acme',
  vxlanTransportMode: 'cluster', vxlanPeers: [], vxlanMtu: null,
  transportVlanId: null, transportDevice: null, transportCidr: null, transportNodeAddresses: null,
  ...over,
})

type Pve = {
  status: any[]
  zones: Record<string, any>
  pendingZones: any[]
  pendingVnets: any[]
  pendingControllers: any[]
  storages: Record<string, any>
  fail?: (path: string, method: string) => boolean
}

let pve: Pve

function writes(): Array<{ method: string; path: string; body: Record<string, string> }> {
  return pveFetchMock.mock.calls
    .filter((c: any[]) => c[2]?.method && c[2].method !== 'GET')
    .map((c: any[]) => ({ method: c[2].method, path: c[1], body: Object.fromEntries((c[2].body as URLSearchParams | undefined)?.entries() ?? []) }))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetClusterGrowthState()
  pve = {
    status: [
      { type: 'cluster', name: 'lab' },
      { type: 'node', name: 'n1', ip: '10.0.0.1' },
      { type: 'node', name: 'n2', ip: '10.0.0.2' },
      { type: 'node', name: 'n3', ip: '10.0.0.3' },
    ],
    zones: { zfoo: { type: 'vxlan', peers: '10.0.0.1,10.0.0.2' } },
    pendingZones: [],
    pendingVnets: [],
    pendingControllers: [],
    storages: {},
  }
  prismaMock.vdc.findMany.mockResolvedValue([vdcRow()])
  prismaMock.vdcPbsPveStorage.findMany.mockResolvedValue([])
  memberPeersMock.mockResolvedValue([])
  pveFetchMock.mockImplementation(async (_c: unknown, path: string, init?: any) => {
    const method = init?.method ?? 'GET'
    if (pve.fail?.(path, method)) throw new Error('PVE 595 unreachable')
    if (path === '/cluster/status') return pve.status
    if (path === '/cluster/sdn/zones?pending=1') return pve.pendingZones
    if (path === '/cluster/sdn/vnets?pending=1') return pve.pendingVnets
    if (path === '/cluster/sdn/controllers?pending=1') return pve.pendingControllers
    if (path === '/cluster/sdn' && method === 'PUT') return 'UPID:apply'
    const zone = /^\/cluster\/sdn\/zones\/([^?]+)(\?pending=1)?$/.exec(path)
    if (zone) {
      if (method === 'PUT') return undefined
      const found = pve.zones[zone[1]]
      if (!found) throw new Error(`PVE 500: sdn 'zone' does not exist`)

      return found
    }
    const storage = /^\/storage\/(.+)$/.exec(path)
    if (storage) {
      if (method === 'PUT') return undefined
      const found = pve.storages[decodeURIComponent(storage[1])]
      if (!found) throw new Error(`PVE 500: storage '${storage[1]}' does not exist`)

      return found
    }
    if (path.startsWith('/nodes/') && path.includes('/tasks/')) return { status: 'stopped', exitstatus: 'OK' }
    throw new Error(`unexpected ${method} ${path}`)
  })
})

describe('followClusterGrowth: VXLAN zone peers', () => {
  it('adds the address of the node that joined, keeps the others, and applies once', async () => {
    expect(await followClusterGrowth('c1')).toBe('done')

    const zonePuts = writes().filter(w => w.path === '/cluster/sdn/zones/zfoo')
    expect(zonePuts).toHaveLength(1)
    expect(zonePuts[0].body.peers).toBe('10.0.0.1,10.0.0.2,10.0.0.3')
    expect(writes().filter(w => w.path === '/cluster/sdn')).toHaveLength(1)
  })

  it('keeps a peer and an MTU set by hand on the zone', async () => {
    pve.zones.zfoo = { type: 'vxlan', peers: '10.0.0.1,192.0.2.9', mtu: 1450 }

    await followClusterGrowth('c1')

    const put = writes().find(w => w.path === '/cluster/sdn/zones/zfoo')
    expect(put?.body.peers).toBe('10.0.0.1,192.0.2.9,10.0.0.2,10.0.0.3')
    expect(put?.body.mtu).toBe('1450')
    expect(put?.body.delete).toBeUndefined()
  })

  it('writes nothing when every node is already a peer', async () => {
    pve.zones.zfoo = { type: 'vxlan', peers: '10.0.0.3,10.0.0.2,10.0.0.1' }

    expect(await followClusterGrowth('c1')).toBe('done')
    expect(writes()).toEqual([])
    expect(pveFetchMock.mock.calls.some((c: any[]) => c[1] === '/cluster/sdn/vnets?pending=1')).toBe(false)
  })

  it('applies one SDN reload for several vDCs of the cluster', async () => {
    pve.zones.zbar = { type: 'vxlan', peers: '10.0.0.1' }
    prismaMock.vdc.findMany.mockResolvedValue([vdcRow(), vdcRow({ id: 'v2', sdnZoneName: 'zbar' })])

    await followClusterGrowth('c1')

    expect(writes().filter(w => w.path.startsWith('/cluster/sdn/zones/'))).toHaveLength(2)
    expect(writes().filter(w => w.path === '/cluster/sdn')).toHaveLength(1)
  })

  it('leaves alone a zone whose peers the provider listed, and a transport network', async () => {
    prismaMock.vdc.findMany.mockResolvedValue([
      vdcRow({ vxlanTransportMode: 'peers', vxlanPeers: ['10.0.0.1'] }),
      vdcRow({ id: 'v2', sdnZoneName: 'zbar', vxlanTransportMode: 'transport' }),
    ])

    expect(await followClusterGrowth('c1')).toBe('done')
    expect(pveFetchMock.mock.calls.some((c: any[]) => String(c[1]).startsWith('/cluster/sdn'))).toBe(false)
  })

  it('leaves alone a zone that is gone or is not VXLAN', async () => {
    pve.zones = { zvlan: { type: 'vlan', bridge: 'vmbr0' } }
    prismaMock.vdc.findMany.mockResolvedValue([vdcRow(), vdcRow({ id: 'v2', sdnZoneName: 'zvlan' })])

    expect(await followClusterGrowth('c1')).toBe('done')
    expect(writes()).toEqual([])
  })

  it.each([
    ['a zone', () => { pve.pendingZones = [{ zone: 'other', state: 'new' }] }],
    ['a VNet', () => { pve.pendingVnets = [{ vnet: 'v', state: 'changed' }] }],
    ['a controller', () => { pve.pendingControllers = [{ controller: 'c', state: 'deleted' }] }],
  ])('writes nothing while %s change of someone else awaits its apply, and asks to come back', async (_what, stage) => {
    stage()

    expect(await followClusterGrowth('c1')).toBe('retry')
    expect(writes()).toEqual([])
  })

  it('keeps the peers of a stretched tenant network', async () => {
    memberPeersMock.mockResolvedValue(['203.0.113.7'])

    await followClusterGrowth('c1')

    expect(writes().find(w => w.path === '/cluster/sdn/zones/zfoo')?.body.peers).toBe('10.0.0.1,10.0.0.2,10.0.0.3,203.0.113.7')
  })

  it('asks to come back when the cluster cannot be read', async () => {
    pve.fail = path => path === '/cluster/status'

    expect(await followClusterGrowth('c1')).toBe('retry')
    expect(writes()).toEqual([])
  })

  it('asks to come back when the apply fails', async () => {
    pve.fail = (path, method) => path === '/cluster/sdn' && method === 'PUT'

    expect(await followClusterGrowth('c1')).toBe('retry')
  })
})

describe('followClusterGrowth: backup storage of the tenant', () => {
  const storageRow = (over: Record<string, unknown> = {}) => ({
    pveStorageName: 'pbs-acme-vdc',
    vdcPbsNamespace: { vdc: { nodes: [{ nodeName: 'n1' }, { nodeName: 'n2' }, { nodeName: 'n3' }] } },
    ...over,
  })

  beforeEach(() => {
    prismaMock.vdc.findMany.mockResolvedValue([])
    prismaMock.vdcPbsPveStorage.findMany.mockResolvedValue([storageRow()])
    pve.storages = { 'pbs-acme-vdc': { storage: 'pbs-acme-vdc', type: 'pbs', nodes: 'n1,n2' } }
  })

  it('opens the storage to the node that joined, only on storages ProxCenter created', async () => {
    expect(await followClusterGrowth('c1')).toBe('done')

    expect(prismaMock.vdcPbsPveStorage.findMany.mock.calls[0][0].where).toEqual({ pveConnectionId: 'c1', managed: true })
    expect(writes()).toEqual([{ method: 'PUT', path: '/storage/pbs-acme-vdc', body: { nodes: 'n1,n2,n3' } }])
  })

  it('never offers the storage to a node that left the cluster', async () => {
    prismaMock.vdcPbsPveStorage.findMany.mockResolvedValue([
      storageRow({ vdcPbsNamespace: { vdc: { nodes: [{ nodeName: 'n1' }, { nodeName: 'n3' }, { nodeName: 'gone' }] } } }),
    ])

    await followClusterGrowth('c1')

    expect(writes()[0].body.nodes).toBe('n1,n2,n3')
  })

  it('leaves alone a storage with no node restriction, one that already lists the nodes, and one that is gone', async () => {
    prismaMock.vdcPbsPveStorage.findMany.mockResolvedValue([
      storageRow({ pveStorageName: 'open' }), storageRow({ pveStorageName: 'full' }), storageRow({ pveStorageName: 'missing' }),
    ])
    pve.storages = { open: { storage: 'open', type: 'pbs' }, full: { storage: 'full', type: 'pbs', nodes: 'n3,n2,n1' } }

    expect(await followClusterGrowth('c1')).toBe('done')
    expect(writes()).toEqual([])
  })

  it('asks to come back when a storage could not be written, after trying the others', async () => {
    prismaMock.vdcPbsPveStorage.findMany.mockResolvedValue([storageRow(), storageRow({ pveStorageName: 'second' })])
    pve.storages.second = { storage: 'second', type: 'pbs', nodes: 'n1' }
    pve.fail = (path, method) => path === '/storage/pbs-acme-vdc' && method === 'PUT'

    expect(await followClusterGrowth('c1')).toBe('retry')
    expect(writes().map(w => w.path)).toContain('/storage/second')
  })
})

describe('noteClusterNodeSync', () => {
  const run = vi.fn<(id: string) => Promise<'done' | 'retry'>>()
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))

  beforeEach(() => {
    run.mockReset()
    run.mockResolvedValue('done')
  })

  it('checks a cluster once when the process first sees it, then only when a node was added', async () => {
    noteClusterNodeSync('c1', 0, run)
    await flush()
    noteClusterNodeSync('c1', 0, run)
    await flush()
    expect(run).toHaveBeenCalledTimes(1)

    noteClusterNodeSync('c1', 2, run)
    await flush()
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenLastCalledWith('c1')
  })

  it('comes back at the next sync after a retry, and gives up after the last attempt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    run.mockResolvedValue('retry')
    for (let i = 0; i < CLUSTER_GROWTH_MAX_ATTEMPTS + 3; i++) {
      noteClusterNodeSync('c1', 0, run)
      await flush()
    }

    expect(run).toHaveBeenCalledTimes(CLUSTER_GROWTH_MAX_ATTEMPTS)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gave up'))
    warn.mockRestore()
  })

  it('never runs two follow-ups of one cluster at once, and keeps the one asked meanwhile', async () => {
    let release: (v: 'done') => void = () => undefined

    run.mockImplementationOnce(() => new Promise<'done'>(resolve => { release = resolve }))
    noteClusterNodeSync('c1', 1, run)
    noteClusterNodeSync('c1', 1, run)
    await flush()
    expect(run).toHaveBeenCalledTimes(1)

    release('done')
    await flush()
    noteClusterNodeSync('c1', 0, run)
    await flush()
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('a follow-up that never ends does not hold the next ones back for ever', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      run.mockImplementationOnce(() => new Promise<'done'>(() => undefined))
      noteClusterNodeSync('c1', 1, run)
      await vi.advanceTimersByTimeAsync(CLUSTER_GROWTH_RUN_TIMEOUT_MS - 1)
      noteClusterNodeSync('c1', 0, run)
      expect(run).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      noteClusterNodeSync('c1', 0, run)
      await vi.advanceTimersByTimeAsync(0)
      expect(run).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not end'))
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a follow-up that throws is retried, never raised', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    run.mockRejectedValueOnce(new Error('boom'))
    noteClusterNodeSync('c1', 1, run)
    await flush()
    noteClusterNodeSync('c1', 0, run)
    await flush()

    expect(run).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
})
