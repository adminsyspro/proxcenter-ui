import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute, readJson } from '@/__tests__/setup/route-test'

vi.mock('@/lib/ceph/tenantGuard', () => ({ denyIaasTenantCeph: vi.fn(async () => null) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: vi.fn(async () => ({ id: 'c1' })), isConnectionNotFoundError: () => false }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: vi.fn<(...args: any[]) => Promise<any>>() }))
vi.mock('@/lib/rbac', () => ({
  checkPermission: vi.fn(async () => null),
  filterVmsByPermission: vi.fn(async (_user: unknown, vms: unknown[]) => vms),
  getRBACContext: vi.fn(async () => ({ userId: 'u1', isAdmin: false, tenantId: 't1', principal: {} })),
  PERMISSIONS: { STORAGE_ADMIN: 'storage.admin', VM_VIEW: 'vm.view' },
}))
vi.mock('@/lib/ssh/node-endpoint', () => ({ resolveNodeSshEndpoint: vi.fn(async (_c: unknown, n: string) => `ip-${n}`) }))
vi.mock('@/lib/ssh/verify-node-target', () => ({ verifyNodeTarget: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/ssh/exec', async original => ({ ...(await original<object>()), executeSSH: vi.fn() }))

import { pveFetch } from '@/lib/proxmox/client'
import { checkPermission, filterVmsByPermission } from '@/lib/rbac'
import { executeSSH } from '@/lib/ssh/exec'
import { verifyNodeTarget } from '@/lib/ssh/verify-node-target'
import { GET } from './route'

const pve = vi.mocked(pveFetch as (...args: any[]) => Promise<any>)
const ssh = vi.mocked(executeSSH as (...args: any[]) => Promise<any>)
const node = (name: string, online = 1) => ({ type: 'node', name, online })
const summary = (peer: string, avg: string) => `peer ${peer}\n10 packets transmitted, 10 received, 0% packet loss, time 1800ms\nrtt min/avg/max/mdev = 0.1/${avg}/2.0/0.1 ms\n`

let replies: Record<string, unknown>
const read = (searchParams: Record<string, string> = { a: 'n1,n2', b: 'n3,n4' }) => callRoute(GET, { params: { id: 'c1' }, searchParams })

beforeEach(() => {
  vi.clearAllMocks()
  replies = {
    '/cluster/status': [{ type: 'cluster', name: 'LAB' }, ...['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map(n => node(n))],
    '/nodes/n1/ceph/mon': [{ name: 'n1', host: 'n1', addr: '10.0.0.1:6789/0' }, { name: 'n3', host: 'n3', addr: '10.0.0.3:6789/0' }],
    '/nodes/n4/network': [{ iface: 'bond1', cidr: '10.0.0.4/24' }],
    '/nodes/n1/ceph/cfg/value': { global: { 'osd-pool-default-size': '3', 'osd-pool-default-min-size': '2' } },
  }
  pve.mockImplementation(async (_c, path: string) => {
    const reply = replies[path.split('?')[0]]
    if (reply === undefined) throw new Error(`unexpected ${path}`)
    return reply
  })
  ssh.mockResolvedValue({ success: true, output: summary('10.0.0.3', '0.8') + summary('10.0.0.4', '0.9') })
})

describe('GET /api/v1/connections/[id]/ceph/stretch-readiness', () => {
  it('returns the default pool size and the latency from each node of a site to each node of the other', async () => {
    const res = await read()

    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({
      data: {
        defaults: { size: 3, minSize: 2 },
        links: null,
        tie: null,
        tieLatency: null,
        latency: {
          error: null,
          pairs: ['n1', 'n2'].flatMap(from => [{ from, to: 'n3', avgMs: 0.8, maxMs: 2, lossPct: 0 }, { from, to: 'n4', avgMs: 0.9, maxMs: 2, lossPct: 0 }]),
        },
      },
    })
    expect(ssh.mock.calls.map(c => c[1])).toEqual(['ip-n1', 'ip-n2'])
    expect(ssh.mock.calls[0][2]).toContain("for p in '10.0.0.3' '10.0.0.4'")
    expect(ssh.mock.calls[0][4]).toEqual({ op: 'ceph.site-latency', readOnly: true, asAccount: true })
  })

  describe('with a tie-breaker', () => {
    const withTie = () => read({ a: 'n1,n2', b: 'n3,n4', tie: 'n5' })

    beforeEach(() => {
      Object.assign(replies, {
        '/cluster/config/nodes': [1, 2, 3, 4, 5].map(i => ({ name: `n${i}`, ring0_addr: `10.9.0.${i}`, ring1_addr: `10.8.0.${i}` })),
        '/cluster/resources': [{ node: 'n5', type: 'qemu', vmid: 100, name: 'web' }, { node: 'n5', type: 'lxc', vmid: 101 }, { node: 'n1', type: 'qemu', vmid: 102, name: 'db' }],
        '/cluster/ha/resources': [{ sid: 'vm:102' }],
        '/cluster/ha/rules': [],
        '/storage': [{ storage: 'local', content: 'images' }],
      })
      ssh.mockImplementation(async (_id, _ip, command: string) => ({ success: true, output: [...command.matchAll(/'([\d.]+)'/g)].map(m => summary(m[1], '1.5')).join('') }))
    })

    it('pings each site from it, on the network of Corosync', async () => {
      const { data } = (await readJson<any>(await withTie()))!

      expect(data.tieLatency).toEqual({ error: null, pairs: ['n1', 'n2', 'n3', 'n4'].map(to => ({ from: 'n5', to, avgMs: 1.5, maxMs: 2, lossPct: 0 })) })
      expect(ssh.mock.calls.filter(c => c[1] === 'ip-n5').map(c => /for p in (.*?);/.exec(c[2])![1])).toEqual(["'10.9.0.1' '10.9.0.2'", "'10.9.0.3' '10.9.0.4'"])
      expect(data.links).toBe(2)
    })

    it('reads what runs on it, and what could', async () => {
      expect(await readJson(await withTie())).toMatchObject({ data: { tie: { node: 'n5', guests: ['web', '101'], resources: ['vm:102'], storages: ['local'] } } })
    })

    it('gives the number of a guest the user may not see, not its name', async () => {
      vi.mocked(filterVmsByPermission).mockResolvedValueOnce([])

      expect(await readJson(await withTie())).toMatchObject({ data: { tie: { guests: ['100', '101'] } } })
      expect(filterVmsByPermission).toHaveBeenCalledWith('u1', [expect.objectContaining({ connId: 'c1', node: 'n5', type: 'qemu', vmid: '100' }), expect.objectContaining({ vmid: '101' })], 'vm.view', 't1')
    })

    it('does not judge the HA resources without their rules, as on PVE 8, unless there is none', async () => {
      delete replies['/cluster/ha/rules']
      expect(await readJson(await withTie())).toMatchObject({ data: { tie: { resources: null, storages: ['local'] } } })
      replies['/cluster/ha/resources'] = []
      expect(await readJson(await withTie())).toMatchObject({ data: { tie: { resources: [] } } })
    })

    it('takes an empty list of storages for a missing right, not for an answer', async () => {
      replies['/storage'] = []

      expect(await readJson(await withTie())).toMatchObject({ data: { tie: { storages: null } } })
    })

    it('measures nothing from a tie-breaker that is down, and still reads what could run on it', async () => {
      replies['/cluster/status'] = ['n1', 'n2', 'n3', 'n4', 'n5'].map(n => node(n, n === 'n5' ? 0 : 1))

      expect(await readJson(await withTie())).toMatchObject({ data: { tieLatency: { pairs: [], error: 'no-address' }, tie: { storages: ['local'] } } })
    })

    it('knows that a host outside the cluster runs no guest of it', async () => {
      expect(await readJson(await read({ a: 'n1', b: 'n3', tie: 'witness' }))).toMatchObject({ data: { tieLatency: { error: 'no-address' }, tie: { node: 'witness', guests: [], resources: [], storages: [] } } })
      expect(pve.mock.calls.map(c => c[1])).not.toContain('/storage')
    })
  })

  it('asks three nodes per site at most, online ones only, those with a monitor first', async () => {
    replies['/cluster/status'] = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'].map(n => node(n, n === 'n2' ? 0 : 1))
    await read({ a: 'n2,n5,n6,n7,n8,n1,ghost', b: 'n3' })

    expect(ssh.mock.calls.map(c => c[1])).toEqual(['ip-n1', 'ip-n5', 'ip-n6'])
  })

  it.each([
    ['SSH off', 'SSH not enabled for this connection', 'ssh-disabled'],
    ['a host key to confirm', 'ssh: handshake failed: ssh host key of 10.0.0.1:22 is not confirmed', 'ssh-host-key'],
    ['an unreachable node', 'connect ETIMEDOUT', 'ssh-failed'],
  ])('gives no figure with %s, and still the default size', async (_name, error, code) => {
    ssh.mockResolvedValue({ success: false, error })

    expect(await readJson(await read())).toMatchObject({ data: { defaults: { size: 3, minSize: 2 }, latency: { pairs: [], error: code } } })
  })

  it('runs nothing on an address that is another node', async () => {
    vi.mocked(verifyNodeTarget).mockResolvedValueOnce({ ok: false, status: 409, error: "reports hostname 'n9'" })
    await read()

    expect(ssh.mock.calls.map(c => c[1])).toEqual(['ip-n2'])
  })

  it('shares the sessions of a check asked twice at once, then measures again', async () => {
    const [x, y] = await Promise.all([read(), read()])

    expect(await readJson(x)).toEqual(await readJson(y))
    expect(ssh).toHaveBeenCalledTimes(2)
    await read()
    expect(ssh).toHaveBeenCalledTimes(4)
  })

  it('survives an SSH session that throws on one node', async () => {
    ssh.mockRejectedValueOnce(new Error('boom'))
    const body = await readJson<{ data: { latency: { pairs: { from: string }[] } } }>(await read())

    expect(new Set(body!.data.latency.pairs.map(p => p.from))).toEqual(new Set(['n2']))
  })

  it('opens no session when no node of the other site has a known Ceph address', async () => {
    replies['/nodes/n1/ceph/mon'] = []

    expect(await readJson(await read())).toMatchObject({ data: { latency: { pairs: [], error: 'no-address' } } })
    expect(ssh).not.toHaveBeenCalled()
  })

  it('says the monitors could not be read, not that they have no address', async () => {
    delete replies['/nodes/n1/ceph/mon']

    expect(await readJson(await read())).toMatchObject({ data: { latency: { pairs: [], error: 'unread' } } })
    expect(ssh).not.toHaveBeenCalled()
  })

  it('leaves out what PVE refuses', async () => {
    delete replies['/nodes/n1/ceph/cfg/value']

    expect(await readJson(await read())).toMatchObject({ data: { defaults: null } })
  })

  it.each([[{ a: 'n1', b: '' }], [{ a: '', b: 'n1' }], [{ a: 'n1,n2', b: 'n2' }], [{ a: 'n1', b: 'n2', tie: 'n2' }]])('refuses %j before any read', async searchParams => {
    expect((await read(searchParams as Record<string, string>)).status).toBe(400)
    expect(pve).not.toHaveBeenCalled()
  })

  it('stops at the permission check', async () => {
    vi.mocked(checkPermission).mockResolvedValueOnce(new Response(null, { status: 403 }) as never)

    expect((await read()).status).toBe(403)
    expect(pve).not.toHaveBeenCalled()
  })

  it('answers 503 when no node is online, 500 when the cluster cannot be read', async () => {
    replies['/cluster/status'] = [node('n1', 0)]
    expect((await read()).status).toBe(503)
    delete replies['/cluster/status']
    expect((await read()).status).toBe(500)
  })
})
