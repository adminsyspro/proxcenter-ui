import { beforeEach, describe, expect, it, vi } from 'vitest'

const { pveFetchMock } = vi.hoisted(() => ({ pveFetchMock: vi.fn() }))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: (...args: any[]) => pveFetchMock(...args),
}))

import { cleanSourceLeftovers } from './sourceLeftovers'

const CONN = { id: 'source-connection' } as any
const FW = '/nodes/pve1/qemu/9935/firewall'

type Answers = Record<string, unknown>

/** GET answers by path; any write succeeds unless `fail` names its path. */
function serve(gets: Answers, fail: Record<string, Error> = {}) {
  pveFetchMock.mockImplementation(async (_conn: unknown, path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const key = method === 'GET' ? path : `${method} ${path}`
    if (fail[key]) throw fail[key]
    if (method !== 'GET') return null
    if (path in gets) return gets[path]
    throw new Error(`PVE 500 ${path}: unexpected`)
  })
}

const NOTHING_LEFT: Answers = {
  '/cluster/resources?type=vm': [{ vmid: 101, type: 'qemu' }],
  '/access/acl': [],
  [`${FW}/rules`]: [],
  [`${FW}/aliases`]: [],
  [`${FW}/ipset`]: [],
  [`${FW}/options`]: { digest: 'd' },
  '/cluster/backup': [],
}

const writes = () => pveFetchMock.mock.calls
  .filter(call => call[2]?.method && call[2].method !== 'GET')
  .map(call => `${call[2].method} ${call[1]}${call[2].body ? ` ${call[2].body}` : ''}`)

describe('cleanSourceLeftovers', () => {
  beforeEach(() => {
    pveFetchMock.mockReset()
  })

  it('touches nothing when a guest already took the VMID again', async () => {
    serve({ ...NOTHING_LEFT, '/cluster/resources?type=vm': [{ vmid: 9935, type: 'lxc' }] })

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935', pool: 'p1' })

    expect(writes()).toEqual([])
    expect(result.cleaned).toEqual([])
    expect(result.left).toEqual(['all: a guest with this VMID exists again on the source cluster'])
  })

  it('touches nothing when the source cluster cannot tell whether the VMID is free', async () => {
    serve(NOTHING_LEFT, {})
    pveFetchMock.mockRejectedValueOnce(new Error('timeout'))

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935', pool: 'p1' })

    expect(writes()).toEqual([])
    expect(result.left[0]).toMatch(/^all: /)
  })

  it('removes the VMID from the pool it belonged to, and accepts that it was not listed', async () => {
    serve(NOTHING_LEFT, { 'PUT /pools/p1': new Error('PVE 500 /pools/p1: VM 9935 is not a pool member') })

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935', pool: 'p1' })

    expect(pveFetchMock).toHaveBeenCalledWith(CONN, '/pools/p1', expect.objectContaining({ method: 'PUT', body: 'vms=9935&delete=1' }))
    expect(result.cleaned).toContain('pool')
    expect(result.left).toEqual([])
  })

  it('removes every ACL entry on the guest path, users, groups and tokens alike, and no other', async () => {
    serve({
      ...NOTHING_LEFT,
      '/access/acl': [
        { path: '/vms/9935', type: 'user', ugid: 'alice@pve', roleid: 'PVEVMUser', propagate: 1 },
        { path: '/vms/9935', type: 'group', ugid: 'ops', roleid: 'PVEVMAdmin', propagate: 1 },
        { path: '/vms/9935', type: 'token', ugid: 'bob@pve!ci', roleid: 'PVEVMUser', propagate: 0 },
        { path: '/vms/99350', type: 'user', ugid: 'alice@pve', roleid: 'PVEVMUser', propagate: 1 },
        { path: '/', type: 'user', ugid: 'alice@pve', roleid: 'PVEAuditor', propagate: 1 },
      ],
    })

    await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935' })

    expect(writes()).toEqual([
      'PUT /access/acl path=%2Fvms%2F9935&roles=PVEVMUser&delete=1&users=alice%40pve',
      'PUT /access/acl path=%2Fvms%2F9935&roles=PVEVMAdmin&delete=1&groups=ops',
      'PUT /access/acl path=%2Fvms%2F9935&roles=PVEVMUser&delete=1&tokens=bob%40pve%21ci',
    ])
  })

  it('empties the guest firewall: rules from the last, aliases, ipsets with their entries, options', async () => {
    serve({
      ...NOTHING_LEFT,
      [`${FW}/rules`]: [{ pos: 0 }, { pos: 1 }],
      [`${FW}/aliases`]: [{ name: 'web' }],
      [`${FW}/ipset`]: [{ name: 'admins' }],
      [`${FW}/options`]: { digest: 'd', enable: 1, log_level_in: 'info' },
    })

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935' })

    expect(writes()).toEqual([
      `DELETE ${FW}/rules/1`,
      `DELETE ${FW}/rules/0`,
      `DELETE ${FW}/aliases/web`,
      `DELETE ${FW}/ipset/admins?force=1`,
      `PUT ${FW}/options delete=enable%2Clog_level_in`,
    ])
    expect(result.cleaned).toContain('firewall')
  })

  it('reads the firewall of a container under its own path', async () => {
    const ct = '/nodes/pve1/lxc/9930/firewall'
    serve({
      ...NOTHING_LEFT,
      [`${ct}/rules`]: [{ pos: 0 }],
      [`${ct}/aliases`]: [],
      [`${ct}/ipset`]: [],
      [`${ct}/options`]: { digest: 'd' },
    })

    await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'lxc', vmid: '9930' })

    expect(writes()).toEqual([`DELETE ${ct}/rules/0`])
  })

  it('updates backup jobs as a purge does: drops the VMID, deletes a job left empty, trims an exclusion', async () => {
    serve({
      ...NOTHING_LEFT,
      '/cluster/backup': [
        { id: 'shared', type: 'vzdump', vmid: '9935,101' },
        { id: 'alone', type: 'vzdump', vmid: '9935' },
        { id: 'all-but', type: 'vzdump', all: 1, exclude: '9935,101' },
        { id: 'all-but-it', type: 'vzdump', all: 1, exclude: '9935' },
        { id: 'other', type: 'vzdump', vmid: '99350,101' },
        { id: 'by-pool', type: 'vzdump', pool: 'p1' },
      ],
    })

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935' })

    expect(writes()).toEqual([
      'PUT /cluster/backup/shared vmid=101',
      'DELETE /cluster/backup/alone',
      'PUT /cluster/backup/all-but exclude=101',
      'PUT /cluster/backup/all-but-it delete=exclude',
    ])
    expect(result.cleaned).toContain('backup jobs')
  })

  it('reports the backup jobs it may not edit instead of failing the cleanup', async () => {
    serve(
      { ...NOTHING_LEFT, '/cluster/backup': [{ id: 'shared', type: 'vzdump', vmid: '9935,101' }] },
      { 'PUT /cluster/backup/shared': new Error('PVE 403 /cluster/backup/shared: Permission check failed (/, Sys.Modify)') },
    )

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935', pool: 'p1' })

    expect(result.cleaned).toEqual(['pool', 'acl', 'firewall'])
    expect(result.left).toEqual(['backup job shared: PVE 403 /cluster/backup/shared: Permission check failed (/, Sys.Modify)'])
  })

  it('goes on with the next step when one fails', async () => {
    serve(NOTHING_LEFT)
    pveFetchMock.mockImplementation(async (_c: unknown, path: string, init?: RequestInit) => {
      if (path === '/access/acl' && !init?.method) throw new Error('PVE 403 /access/acl: no Sys.Audit')
      return (NOTHING_LEFT as any)[path] ?? null
    })

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935' })

    expect(result.left).toEqual(['acl: PVE 403 /access/acl: no Sys.Audit'])
    expect(result.cleaned).toEqual(['firewall', 'backup jobs'])
  })

  it('stops as soon as a guest takes the VMID while the cleanup runs, keeping its ACLs and firewall', async () => {
    let reads = 0
    serve({
      ...NOTHING_LEFT,
      '/access/acl': [{ path: '/vms/9935', type: 'user', ugid: 'alice@pve', roleid: 'PVEVMUser' }],
      [`${FW}/rules`]: [{ pos: 0 }],
    })
    const answer = pveFetchMock.getMockImplementation()!
    pveFetchMock.mockImplementation(async (c: unknown, path: string, init?: RequestInit) => {
      if (path === '/cluster/resources?type=vm') return ++reads === 1 ? [] : [{ vmid: 9935, type: 'lxc' }]
      return answer(c, path, init)
    })

    const result = await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935', pool: 'p1' })

    expect(writes()).toEqual(['PUT /pools/p1 vms=9935&delete=1'])
    expect(result.cleaned).toEqual(['pool'])
    expect(result.left).toEqual(['acl and the next steps: a guest with this VMID exists again on the source cluster'])
  })

  it('reads the VMID again before each step after the first', async () => {
    serve(NOTHING_LEFT)

    await cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '9935', pool: 'p1' })

    // Once up front, then before acl, firewall and backup jobs.
    expect(pveFetchMock.mock.calls.filter(call => call[1] === '/cluster/resources?type=vm')).toHaveLength(4)
  })

  it('refuses a VMID that is not a plain number', async () => {
    serve(NOTHING_LEFT)

    await expect(cleanSourceLeftovers(CONN, { node: 'pve1', type: 'qemu', vmid: '99/../1' })).rejects.toThrow()
    expect(pveFetchMock).not.toHaveBeenCalled()
  })
})
