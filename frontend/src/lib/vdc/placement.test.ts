// Where a vDC tenant's new guest goes: the server picks the host (spec lot 2),
// least loaded among the online vDC nodes, with the score the creation
// dialogs used to compute in the browser (cpu% + 1.5 x ram%).
import { describe, expect, it, vi } from 'vitest'

const { pveFetchMock } = vi.hoisted(() => ({ pveFetchMock: vi.fn() }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveFetchMock(...a) }))

import { isPlacementNodeUsable, narrowNodes, pickPlacementNode, readPlacementNodes, readStorageMap, readZonePeerNodes, vdcPlacementRefusal, type PlacementNode } from './placement'

const n = (node: string, cpu: number, memPct: number, extra: Partial<PlacementNode> = {}): PlacementNode =>
  ({ node, status: 'online', cpu, maxcpu: 8, mem: memPct, maxmem: 100, ...extra })

const ALL = new Set<string>()

describe('pickPlacementNode', () => {
  it('picks the lowest cpu% + 1.5 x ram% score', () => {
    // a: 50 + 1.5*10 = 65 ; b: 10 + 1.5*40 = 70 ; c: 20 + 1.5*20 = 50
    expect(pickPlacementNode([n('a', 0.5, 10), n('b', 0.1, 40), n('c', 0.2, 20)], ALL)).toBe('c')
  })

  it('skips an offline node, a node in HA maintenance and a node outside the vDC', () => {
    const nodes = [
      n('off', 0, 0, { status: 'offline' }),
      n('maint', 0, 0, { hastate: 'maintenance' }),
      n('foreign', 0, 0),
      n('busy', 0.9, 90),
    ]

    expect(pickPlacementNode(nodes, new Set(['off', 'maint', 'busy']))).toBe('busy')
  })

  it('treats an empty allowed set as the whole cluster', () => {
    expect(pickPlacementNode([n('x', 0.9, 90), n('y', 0.1, 10)], ALL)).toBe('y')
  })

  it('returns null when no node can take a guest', () => {
    expect(pickPlacementNode([n('off', 0, 0, { status: 'offline' })], ALL)).toBeNull()
    expect(pickPlacementNode([], ALL)).toBeNull()
  })

  it('breaks a tie by node name', () => {
    expect(pickPlacementNode([n('pve2', 0.1, 10), n('pve1', 0.1, 10)], ALL)).toBe('pve1')
  })

  it('scores a node without maxmem on its cpu only', () => {
    expect(pickPlacementNode([n('a', 0.3, 0, { maxmem: 0 }), n('b', 0.1, 50)], ALL)).toBe('a')
  })
})

describe('isPlacementNodeUsable', () => {
  const nodes = [n('pve1', 0.1, 10), n('pve2', 0, 0, { status: 'offline' }), n('pve3', 0, 0, { hastate: 'maintenance' })]

  it('is true for an online node of the vDC', () => {
    expect(isPlacementNodeUsable(nodes, new Set(['pve1']), 'pve1')).toBe(true)
  })

  it('is false for an offline node, a node in maintenance, an unknown node or a node outside the vDC', () => {
    expect(isPlacementNodeUsable(nodes, ALL, 'pve2')).toBe(false)
    expect(isPlacementNodeUsable(nodes, ALL, 'pve3')).toBe(false)
    expect(isPlacementNodeUsable(nodes, ALL, 'pve9')).toBe(false)
    expect(isPlacementNodeUsable(nodes, new Set(['pve2']), 'pve1')).toBe(false)
  })
})

describe('readPlacementNodes', () => {
  it('reads the node rows of the cluster resources in one call', async () => {
    pveFetchMock.mockResolvedValue([{ node: 'pve1', status: 'online', cpu: 0.1, maxcpu: 8, mem: 1, maxmem: 2, hastate: 'online', type: 'node' }])

    const nodes = await readPlacementNodes({ id: 'c' })

    expect(pveFetchMock).toHaveBeenCalledTimes(1)
    expect(pveFetchMock).toHaveBeenCalledWith({ id: 'c' }, '/cluster/resources?type=node')
    expect(nodes).toEqual([{ node: 'pve1', status: 'online', cpu: 0.1, maxcpu: 8, mem: 1, maxmem: 2, hastate: 'online' }])
  })
})

describe('vdcPlacementRefusal', () => {
  it('is null when the node is online and out of maintenance', async () => {
    pveFetchMock.mockResolvedValue([{ node: 'pve1', status: 'online' }])

    expect(await vdcPlacementRefusal({ id: 'c' }, 'pve1')).toBeNull()
  })

  it('answers 503 with its code for a node offline, in maintenance or unknown', async () => {
    pveFetchMock.mockResolvedValue([{ node: 'pve1', status: 'offline' }, { node: 'pve2', status: 'online', hastate: 'maintenance' }])

    for (const node of ['pve1', 'pve2', 'pve9']) {
      const res = await vdcPlacementRefusal({ id: 'c' }, node)
      expect(res?.status).toBe(503)
      expect((await res?.json()).code).toBe('VDC_PLACEMENT_UNAVAILABLE')
    }
  })

  it('answers 503 when the cluster cannot be read, or answers something else than a list', async () => {
    pveFetchMock.mockRejectedValueOnce(new Error('timeout'))
    expect((await vdcPlacementRefusal({ id: 'c' }, 'pve1'))?.status).toBe(503)

    pveFetchMock.mockResolvedValueOnce('UPID:x')
    expect((await vdcPlacementRefusal({ id: 'c' }, 'pve1'))?.status).toBe(503)
  })
})

describe('placement on a node that holds the vDC storage', () => {
  it('skips a least loaded node that does not hold the storage', () => {
    const nodes = [n('new', 0, 0), n('old', 0.5, 50)]

    expect(pickPlacementNode(nodes, ALL, new Set(['old']))).toBe('old')
  })

  it('returns null when no usable node holds the storage', () => {
    expect(pickPlacementNode([n('new', 0, 0)], ALL, new Set())).toBeNull()
  })

  it('reads where each storage is available, and its type, in one call', async () => {
    pveFetchMock.mockReset().mockResolvedValue([
      { type: 'storage', storage: 'ceph', node: 'pve1', status: 'available', plugintype: 'rbd' },
      { type: 'storage', storage: 'ceph', node: 'pve2', status: 'unknown', plugintype: 'rbd' },
      { type: 'storage', storage: 'pbs-t', node: 'pve3', status: 'available', plugintype: 'pbs' },
    ])

    const map = await readStorageMap({ id: 'c' })

    expect(map.get('ceph')).toEqual({ type: 'rbd', nodes: new Set(['pve1']) })
    expect(map.get('pbs-t')).toEqual({ type: 'pbs', nodes: new Set(['pve3']) })
    expect(pveFetchMock).toHaveBeenCalledWith({ id: 'c' }, '/cluster/resources?type=storage')
  })
})

describe('narrowNodes: what a vDC needs on its host beyond the primary storage', () => {
  const base = new Set(['old1', 'old2', 'new'])

  it('keeps the nodes every constraint names', () => {
    expect(narrowNodes(base, [new Set(['old1', 'old2']), new Set(['old2', 'new'])])).toEqual(new Set(['old2']))
  })

  it('ignores a constraint that could not be determined (undefined or empty)', () => {
    expect(narrowNodes(base, [undefined, new Set()])).toEqual(base)
  })

  it('ignores a constraint that would leave no node, rather than block every creation', () => {
    expect(narrowNodes(base, [new Set(['elsewhere']), new Set(['old1'])])).toEqual(new Set(['old1']))
  })

  it('starts from the constraints when there is no base', () => {
    expect(narrowNodes(undefined, [new Set(['old1'])])).toEqual(new Set(['old1']))
    expect(narrowNodes(undefined, [])).toBeUndefined()
  })
})

describe('readZonePeerNodes', () => {
  const wire = (zone: unknown, status: unknown) => pveFetchMock.mockReset().mockImplementation(async (_c: unknown, path: string) => {
    if (path.startsWith('/cluster/sdn/zones/')) {
      if (zone instanceof Error) throw zone
      return zone
    }
    return status
  })
  const STATUS = [
    { type: 'cluster', name: 'c' },
    { type: 'node', name: 'pve1', ip: '10.0.0.1' },
    { type: 'node', name: 'pve2', ip: '10.0.0.2' },
    { type: 'node', name: 'pve4', ip: '10.0.0.4' },
  ]

  it('names the nodes whose address is a peer of the VXLAN zone', async () => {
    wire({ type: 'vxlan', peers: '10.0.0.1, 10.0.0.2' }, STATUS)

    expect(await readZonePeerNodes({ id: 'c' }, 'zvdc')).toEqual(new Set(['pve1', 'pve2']))
    expect(pveFetchMock).toHaveBeenCalledWith({ id: 'c' }, '/cluster/sdn/zones/zvdc')
  })

  it('is undefined for a zone that is not VXLAN, has no zone name, or cannot be read', async () => {
    wire({ type: 'vlan', bridge: 'vmbr0' }, STATUS)
    expect(await readZonePeerNodes({ id: 'c' }, 'zvlan')).toBeUndefined()

    expect(await readZonePeerNodes({ id: 'c' }, null)).toBeUndefined()

    wire(new Error('timeout'), STATUS)
    expect(await readZonePeerNodes({ id: 'c' }, 'zvdc')).toBeUndefined()
  })

  it('is empty when the peers are on a dedicated transport network (no node address matches)', async () => {
    wire({ type: 'vxlan', peers: '172.16.0.1,172.16.0.2' }, STATUS)

    expect(await readZonePeerNodes({ id: 'c' }, 'zvdc')).toEqual(new Set())
  })
})
