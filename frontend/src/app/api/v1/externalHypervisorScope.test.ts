/**
 * The external hypervisor sources (VMware, XCP-ng, Hyper-V, Nutanix) are read
 * with the credentials of their connection: each route judges the caller on
 * THAT connection, before anything is read from it. Without the resource, a
 * grant on a single VM elsewhere was enough to list them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const h = vi.hoisted(() => ({ checkPermission: vi.fn(), findUnique: vi.fn() }))

vi.mock('@/lib/rbac', () => ({ checkPermission: h.checkPermission, PERMISSIONS: { CONNECTION_VIEW: 'connection.view' } }))
vi.mock('@/lib/tenant', () => ({ getSessionPrisma: async () => ({ connection: { findUnique: h.findUnique } }) }))

const ROUTES: Array<[string, 'GET' | 'POST', () => Promise<any>]> = [
  ['vmware/[id]/status', 'GET', () => import('./vmware/[id]/status/route')],
  ['vmware/[id]/vms', 'GET', () => import('./vmware/[id]/vms/route')],
  ['vmware/[id]/vms/[vmid]', 'GET', () => import('./vmware/[id]/vms/[vmid]/route')],
  ['vmware/[id]/vms/networks', 'POST', () => import('./vmware/[id]/vms/networks/route')],
  ['xcpng/[id]/status', 'GET', () => import('./xcpng/[id]/status/route')],
  ['xcpng/[id]/vms', 'GET', () => import('./xcpng/[id]/vms/route')],
  ['xcpng/[id]/vms/[vmid]', 'GET', () => import('./xcpng/[id]/vms/[vmid]/route')],
  ['hyperv/[id]/status', 'GET', () => import('./hyperv/[id]/status/route')],
  ['hyperv/[id]/vms', 'GET', () => import('./hyperv/[id]/vms/route')],
  ['hyperv/[id]/vms/[vmid]', 'GET', () => import('./hyperv/[id]/vms/[vmid]/route')],
  ['nutanix/[id]/status', 'GET', () => import('./nutanix/[id]/status/route')],
  ['nutanix/[id]/vms', 'GET', () => import('./nutanix/[id]/vms/route')],
  ['nutanix/[id]/vms/[vmid]', 'GET', () => import('./nutanix/[id]/vms/[vmid]/route')],
]

beforeEach(() => {
  h.findUnique.mockReset().mockResolvedValue(null)
  h.checkPermission.mockReset().mockImplementation(async (_permission: string, type?: string, id?: string) =>
    (type === 'connection' && id === 'granted' ? null : Response.json({ error: 'forbidden' }, { status: 403 })))
})

describe('external hypervisor routes', () => {
  it.each(ROUTES)('%s judges the caller on the connection it reads', async (_name, method, load) => {
    const handler = (await load())[method]
    const call = (id: string) => callRoute(handler, { method, params: { id, vmid: 'vm-1' }, ...(method === 'POST' ? { body: { vmids: ['vm-1'] } } : {}) })

    expect((await call('elsewhere')).status).toBe(403)
    expect(h.findUnique).not.toHaveBeenCalled()
    // Granted: past the gate, and this fake tenant holds no such connection.
    expect((await call('granted')).status).toBe(404)
  })
})
