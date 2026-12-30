import { beforeEach, describe, expect, it, vi } from 'vitest'

const visibilityMock = vi.fn()
const mappingMock = vi.fn()
const pveFetchMock = vi.fn()
const findManyMock = vi.fn()

vi.mock('./infraVisibility', () => ({ resolveInfraVisibility: (...a: unknown[]) => visibilityMock(...a) }))
vi.mock('../repository', () => ({ getNodeMapping: (...a: unknown[]) => mappingMock(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveFetchMock(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findMany: (...a: unknown[]) => findManyMock(...a) } } }))
const rbacCtxMock = vi.fn()
const hasPermissionMock = vi.fn()
const guardMock = vi.fn()
vi.mock('@/lib/rbac', () => ({
  getRBACContext: (...a: unknown[]) => rbacCtxMock(...a),
  hasPermission: (...a: unknown[]) => hasPermissionMock(...a),
  PERMISSIONS: { VM_VIEW: 'vm.view', NODE_VIEW: 'node.view' },
}))
vi.mock('@/lib/rbac/rrdScope', () => ({
  resolveRrdScope: (connId: string, path: string) => ({ permission: 'vm.view', resourceType: 'vm', resourceId: `${connId}:${path}` }),
}))
vi.mock('@/lib/vdc/guestGuard', () => ({ guardSessionGuest: (...a: unknown[]) => guardMock(...a) }))

import { clearPveGuestCache, matchNodeVms, resolveNodeVms, sessionCanSee, type PveGuestRow } from './nodeVms'

const guest = (vmid: number, name: string, node = 'pve1', connectionId = 'c1', type: 'qemu' | 'lxc' = 'qemu'): PveGuestRow =>
  ({ vmid, name, node, type, connectionId, connectionName: connectionId.toUpperCase() })

describe('matchNodeVms', () => {
  it('follows the recorded VM to the Proxmox node it runs on now', () => {
    const [n] = matchNodeVms(['cp-1'], [{ nodeName: 'cp-1', connectionId: 'c1', vmid: 101 }], [guest(101, 'something-else', 'pve2')])
    expect(n).toEqual({ node: 'cp-1', link: 'recorded', connectionId: 'c1', connectionName: 'C1', pveNode: 'pve2', vmid: 101, type: 'qemu' })
  })

  it('says a recorded VM is gone rather than guessing by name', () => {
    const [n] = matchNodeVms(['cp-1'], [{ nodeName: 'cp-1', connectionId: 'c1', vmid: 101 }], [guest(202, 'cp-1')])
    expect(n).toEqual({ node: 'cp-1', link: 'none', reason: 'gone' })
  })

  it('links an unrecorded node to the VM of the same name, ignoring case and the domain', () => {
    const got = matchNodeVms(['Worker-1', 'worker-2.lab.local', 'worker-3'], [], [guest(1, 'worker-1'), guest(2, 'worker-2'), guest(3, 'WORKER-3.lab.local', 'pve3', 'c2', 'lxc')])
    expect(got.map(n => [n.node, n.link, n.vmid, n.pveNode, n.type])).toEqual([
      ['Worker-1', 'name', 1, 'pve1', 'qemu'],
      ['worker-2.lab.local', 'name', 2, 'pve1', 'qemu'],
      ['worker-3', 'name', 3, 'pve3', 'lxc'],
    ])
  })

  it('never picks one of two VMs that share the name', () => {
    const [n] = matchNodeVms(['worker-1'], [], [guest(1, 'worker-1', 'pve1', 'c1'), guest(1, 'worker-1', 'pve1', 'c2')])
    expect(n).toEqual({ node: 'worker-1', link: 'none', reason: 'ambiguous' })
  })

  it('says a recorded VM the caller may not see is forbidden, with nothing about where it runs', () => {
    const [n] = matchNodeVms(['cp-1'], [{ nodeName: 'cp-1', connectionId: 'c1', vmid: 101 }], [guest(101, 'cp-1')], { allowed: () => false })
    expect(n).toEqual({ node: 'cp-1', link: 'none', reason: 'forbidden' })
  })

  it('never matches by name a VM the caller may not see, nor counts it as a second candidate', () => {
    const allowed = (g: PveGuestRow) => g.connectionId === 'c1'
    expect(matchNodeVms(['w-1'], [], [guest(1, 'w-1', 'pve1', 'c2')], { allowed })).toEqual([{ node: 'w-1', link: 'none', reason: 'no_match' }])
    expect(matchNodeVms(['w-1'], [], [guest(1, 'w-1', 'pve1', 'c1'), guest(1, 'w-1', 'pve1', 'c2')], { allowed })[0]).toMatchObject({ link: 'name', connectionId: 'c1' })
  })

  it('tells a recorded VM on a connection that did not answer from one that is gone or out of sight', () => {
    const rec = [{ nodeName: 'cp-1', connectionId: 'c9', vmid: 101 }]
    expect(matchNodeVms(['cp-1'], rec, [], { unavailable: new Set(['c9']) })[0]).toEqual({ node: 'cp-1', link: 'none', reason: 'connection_unavailable' })
    expect(matchNodeVms(['cp-1'], rec, [], { visible: new Set(['c1']) })[0]).toEqual({ node: 'cp-1', link: 'none', reason: 'forbidden' })
  })

  it('says when no VM matches', () => {
    expect(matchNodeVms(['metal-1'], [], [guest(1, 'worker-1')])).toEqual([{ node: 'metal-1', link: 'none', reason: 'no_match' }])
  })
})

describe('resolveNodeVms', () => {
  beforeEach(() => {
    clearPveGuestCache()
    visibilityMock.mockReset().mockResolvedValue({ enabled: true, connectionFilter: null })
    mappingMock.mockReset().mockResolvedValue([])
    findManyMock.mockReset().mockResolvedValue([{ id: 'c1', name: 'PVE-PROD', tenantId: 't1' }])
    pveFetchMock.mockReset().mockResolvedValue([{ vmid: 101, name: 'cp-1', node: 'pve1', type: 'qemu' }])
    rbacCtxMock.mockReset().mockResolvedValue({ userId: 'u1', tenantId: 't1' })
    hasPermissionMock.mockReset().mockResolvedValue(true)
    guardMock.mockReset().mockResolvedValue(null)
  })

  it('reads the guests of each visible connection once a minute at most', async () => {
    const a = await resolveNodeVms('t1', 'k1', ['cp-1'])
    await resolveNodeVms('t1', 'k1', ['cp-1'])
    expect(a.nodes).toEqual([{ node: 'cp-1', link: 'name', connectionId: 'c1', connectionName: 'PVE-PROD', pveNode: 'pve1', vmid: 101, type: 'qemu' }])
    expect(pveFetchMock).toHaveBeenCalledTimes(1)
    expect(pveFetchMock.mock.calls[0][1]).toBe('/cluster/resources?type=vm')
    expect(findManyMock.mock.calls[0][0].where).toEqual({ type: 'pve' })
  })

  it('never takes a template for a node', async () => {
    pveFetchMock.mockResolvedValue([{ vmid: 9000, name: 'cp-1', node: 'pve1', type: 'qemu', template: 1 }])
    expect((await resolveNodeVms('t1', 'k1', ['cp-1'])).nodes[0]).toEqual({ node: 'cp-1', link: 'none', reason: 'no_match' })
  })

  it('keeps to the connections the caller may see', async () => {
    visibilityMock.mockResolvedValue({ enabled: true, connectionFilter: new Set(['c1']) })
    await resolveNodeVms('t1', 'k1', ['cp-1'])
    expect(findManyMock.mock.calls[0][0].where).toEqual({ type: 'pve', id: { in: ['c1'] } })
  })

  it('links nothing when the caller sees no Proxmox infrastructure', async () => {
    visibilityMock.mockResolvedValue({ enabled: false, connectionFilter: null })
    expect((await resolveNodeVms('t1', 'k1', ['cp-1'])).nodes).toEqual([{ node: 'cp-1', link: 'none', reason: 'no_visibility' }])
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('checks vm.view only on the candidate VMs, and drops those refused', async () => {
    pveFetchMock.mockResolvedValue([{ vmid: 101, name: 'cp-1', node: 'pve1', type: 'qemu' }, { vmid: 102, name: 'other', node: 'pve1', type: 'qemu' }])
    hasPermissionMock.mockResolvedValue(false)
    expect((await resolveNodeVms('t1', 'k1', ['cp-1'])).nodes).toEqual([{ node: 'cp-1', link: 'none', reason: 'no_match' }])
    expect(hasPermissionMock).toHaveBeenCalledTimes(1)
    expect(hasPermissionMock.mock.calls[0][0]).toMatchObject({ userId: 'u1', tenantId: 't1', permission: 'vm.view', resourceType: 'vm' })
  })

  it('reads the connections side by side, and remembers one that failed for a while', async () => {
    findManyMock.mockResolvedValue([{ id: 'c1', name: 'A', tenantId: 't1' }, { id: 'c2', name: 'B', tenantId: 't1' }])
    let release!: () => void
    pveFetchMock.mockImplementationOnce(() => new Promise((_, reject) => { release = () => reject(new Error('timeout')) }))
      .mockResolvedValueOnce([{ vmid: 7, name: 'cp-1', node: 'pve9', type: 'qemu' }])
    const pending = resolveNodeVms('t1', 'k1', ['cp-1'])
    await vi.waitFor(() => expect(pveFetchMock).toHaveBeenCalledTimes(2))
    release()
    expect((await pending).nodes[0]).toMatchObject({ link: 'name', connectionId: 'c2' })
    await resolveNodeVms('t1', 'k1', ['cp-1'])
    expect(pveFetchMock).toHaveBeenCalledTimes(2)
  })

  it('skips a connection that does not answer', async () => {
    findManyMock.mockResolvedValue([{ id: 'c1', name: 'A', tenantId: 't1' }, { id: 'c2', name: 'B', tenantId: 't1' }])
    pveFetchMock.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([{ vmid: 7, name: 'cp-1', node: 'pve9', type: 'qemu' }])
    const { nodes } = await resolveNodeVms('t1', 'k1', ['cp-1'])
    expect(nodes[0]).toMatchObject({ link: 'name', connectionId: 'c2', vmid: 7 })
  })
})

describe('sessionCanSee', () => {
  const g = guest(101, 'cp-1')
  beforeEach(() => {
    rbacCtxMock.mockReset().mockResolvedValue({ userId: 'u1', tenantId: 't1' })
    hasPermissionMock.mockReset().mockResolvedValue(true)
    guardMock.mockReset().mockResolvedValue(null)
  })

  it('needs vm.view on the VM and the vDC guard to pass', async () => {
    expect(await sessionCanSee(g)).toBe(true)
    expect(guardMock.mock.calls[0][0]).toMatchObject({ connectionId: 'c1', type: 'qemu', node: 'pve1', vmid: '101', allowMovedNode: true })
    guardMock.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await sessionCanSee(g)).toBe(false)
    hasPermissionMock.mockResolvedValue(false)
    expect(await sessionCanSee(g)).toBe(false)
  })

  it('sees nothing without a session', async () => {
    rbacCtxMock.mockResolvedValue(null)
    expect(await sessionCanSee(g)).toBe(false)
    expect(hasPermissionMock).not.toHaveBeenCalled()
  })
})
