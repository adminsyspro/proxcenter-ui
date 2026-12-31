import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'
import type { CephNetworks } from '@/lib/ceph/serverNetworks'

const tenant = vi.hoisted(() => ({ denied: null as Response | null }))

vi.mock('@/lib/ceph/tenantGuard', () => ({ denyIaasTenantCeph: async () => tenant.denied }))
vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: vi.fn(async (id: string) => {
    if (id === 'gone') throw new Error('gone')

    return { id }
  }),
  isConnectionNotFoundError: (e: unknown) => e instanceof Error && e.message === 'gone',
}))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn() }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: vi.fn(),
  buildNodeResourceId: (id: string, node: string) => `${id}:${node}`,
  PERMISSIONS: { CONNECTION_VIEW: 'connection.view', NODE_NETWORK: 'node.network' },
}))

import { pveFetch } from '@/lib/proxmox/client'
import { checkPermission } from '@/lib/rbac'

import { GET } from './route'

const NODES = ['n1', 'n2', 'n3']
const CFG = '/nodes/n1/ceph/cfg/value?config-keys=global%3Apublic_network%3Bglobal%3Acluster_network'
const asked = () => vi.mocked(pveFetch).mock.calls.map(c => c[1])
const get = (id = 'c1') => callRoute(GET, { params: { id }, method: 'GET' })

function pve(over: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    '/cluster/status': [{ type: 'cluster' }, ...NODES.map((name, i) => ({ type: 'node', name, online: i < 2 ? 1 : 0 }))],
    '/cluster/ceph/metadata?scope=versions': { node: { n1: {}, n2: {} } },
    [CFG]: { global: { 'public-network': '10.1.0.0/24', 'cluster-network': '10.2.0.0/24' } },
    '/cluster/config/nodes': NODES.map((node, i) => ({ node, ring0_addr: `10.3.0.${i + 1}` })),
    '/nodes/n1/network': [{ iface: 'eno1', cidr: '10.1.0.1/24', active: 1 }, { iface: 'eno3', cidr: '10.3.0.1/24', active: 1 }],
    '/nodes/n2/network': [{ iface: 'eno1', cidr: '10.1.0.2/24', active: 1 }],
    ...over,
  }

  vi.mocked(pveFetch).mockImplementation(async (_c, path) => {
    if (!(path in answers) || answers[path] instanceof Error) throw answers[path] ?? new Error(`unexpected ${path}`)

    return answers[path] as never
  })
}

async function read() {
  const res = await get()

  expect(res.status).toBe(200)

  return (await readJson<{ data: CephNetworks }>(res))!.data
}

beforeEach(() => {
  vi.clearAllMocks()
  tenant.denied = null
  vi.mocked(checkPermission).mockResolvedValue(null)
  pve()
})

describe('GET /api/v1/connections/[id]/ceph/networks', () => {
  it('reads the cluster once and each online node once, never a node that is off', async () => {
    const data = await read()

    expect(data.nets.map(n => n.id)).toEqual(['public', 'cluster', 'corosync0'])
    expect(data.nodes.n1?.map(a => a.net)).toEqual(['public', 'corosync0'])
    expect(data.nodes.n3).toBeNull()
    expect([...asked()].sort((a, b) => a.localeCompare(b))).toEqual(['/cluster/ceph/metadata?scope=versions', '/cluster/config/nodes', '/cluster/status', '/nodes/n1/network', '/nodes/n2/network', CFG].sort((a, b) => a.localeCompare(b)))
  })

  it('keeps to itself the addresses of a node whose network the user may not see, and does not read it', async () => {
    vi.mocked(checkPermission).mockImplementation(async (_p, _t, resource) => (resource === 'c1:n1' ? new Response(null, { status: 403 }) as never : null))

    const text = JSON.stringify(await read())

    expect(text).not.toContain('10.1.0.1')
    expect(text).not.toContain('10.3.0.1')
    expect(asked()).not.toContain('/nodes/n1/network')
  })

  it('goes on with what PVE refuses, and says it', async () => {
    pve({ [CFG]: new Error('403'), '/cluster/config/nodes': new Error('403'), '/nodes/n2/network': new Error('595') })

    expect(await read()).toMatchObject({ nets: [], unread: ['ceph', 'corosync'], nodes: { n2: null } })
  })

  it('is refused before any read without the right to see the connection, and to a vDC tenant', async () => {
    vi.mocked(checkPermission).mockResolvedValueOnce(new Response(null, { status: 403 }) as never)
    expect((await get()).status).toBe(403)

    tenant.denied = new Response(null, { status: 404 })
    expect((await get()).status).toBe(404)
    expect(pveFetch).not.toHaveBeenCalled()
  })

  it('answers 404 without an online node or a connection, and 500 without details', async () => {
    pve({ '/cluster/status': [{ type: 'node', name: 'n1', online: 0 }] })
    expect((await get()).status).toBe(404)
    expect((await get('gone')).status).toBe(404)

    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    pve({ '/cluster/status': new Error('secret\nhost') })
    const res = await get()

    expect(res.status).toBe(500)
    expect(JSON.stringify(await readJson(res))).not.toContain('secret')
    log.mockRestore()
  })
})
