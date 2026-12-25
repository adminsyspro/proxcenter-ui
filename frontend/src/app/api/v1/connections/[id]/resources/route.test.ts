/**
 * GET /api/v1/connections/[id]/resources: a vDC session lists its own guests only, and that subset must not drop
 * the cached configs of the other guests of the connection (the disk totals and the NIC flags the firewall coverage
 * reads, UA46).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const h = vi.hoisted(() => ({
  attach: vi.fn(async (..._a: any[]) => undefined),
  visible: new Set<string>(),
  rbac: { isAdmin: true } as { isAdmin: boolean; userId?: string; principal?: string; tenantId?: string },
  filter: vi.fn(async (_principal: unknown, list: Array<{ vmid: string }>) => list.filter(g => g.vmid === '103')),
}))

const RESOURCES = [
  { type: 'node', node: 'pve1', status: 'online' },
  { type: 'lxc', vmid: 101, node: 'pve1', name: 'a' },
  { type: 'lxc', vmid: 102, node: 'pve1', name: 'b' },
  { type: 'qemu', vmid: 103, node: 'pve1', name: 'c' },
]

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: async () => RESOURCES }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async () => ({ id: 'conn-1' }) }))
vi.mock('@/lib/rbac', () => ({
  getRBACContext: async () => h.rbac,
  filterVmsByPermission: h.filter,
  checkPermission: async () => null,
  PERMISSIONS: { VM_VIEW: 'vm.view' },
}))
vi.mock('@/lib/vdc/guestGuard', () => ({
  sessionGuestVisibility: async () => ({ ok: true, visibility: { has: (type: string, vmid: number) => h.visible.size === 0 || h.visible.has(`${type}/${vmid}`) } }),
}))
vi.mock('@/lib/inventory/guestDiskTotals', () => ({
  attachGuestDiskTotals: (...a: any[]) => h.attach(...a),
  onlineNodeSet: () => new Set(['pve1']),
}))

import { GET } from './route'

// The route's own signature is narrower than the harness's (its declared answer may be undefined): same call.
const get = () => callRoute(GET as Parameters<typeof callRoute>[0], { params: { id: 'conn-1' } })

beforeEach(() => {
  h.attach.mockClear()
  h.visible.clear()
  h.filter.mockClear()
  h.rbac = { isAdmin: true }
})

describe('GET /api/v1/connections/[id]/resources: cached guest configs', () => {
  it('says the list is partial for a vDC session, so nothing of the other guests is dropped', async () => {
    h.visible.add('lxc/101')

    const res = await get()

    expect(res.status).toBe(200)
    const [, , guests, opts] = h.attach.mock.calls[0]
    expect(guests).toHaveLength(1)
    expect(opts).toMatchObject({ partial: true, blocking: false })
  })

  it('says the list is complete when every guest is visible', async () => {
    await get()

    const [, , guests, opts] = h.attach.mock.calls[0]
    expect(guests).toHaveLength(3)
    expect(opts).toMatchObject({ partial: false })
  })
})

describe('GET /api/v1/connections/[id]/resources: scoped callers', () => {
  it.each([
    ['a user, by its id', { userId: 'u1', principal: 'user:u1' }, 'u1'],
    ['a service account, which has no user id, by its principal', { principal: 'service:s1' }, 'service:s1'],
  ])('filters the guests of %s', async (_label, who, expected) => {
    h.rbac = { isAdmin: false, tenantId: 'default', ...who }

    const res = await get()

    expect(h.filter.mock.calls[0][0]).toBe(expected)
    expect((await res.json()).data.map((g: { vmid: number }) => g.vmid)).toEqual([103])
  })

  it('does not filter for an administrator', async () => {
    const res = await get()

    expect(h.filter).not.toHaveBeenCalled()
    expect((await res.json()).data).toHaveLength(3)
  })
})
