import { describe, it, expect, vi, beforeEach } from 'vitest'

const permMock = vi.fn()
const tenantMock = vi.fn()
const findMock = vi.fn()
vi.mock('../requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('../strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('./repository', () => ({ findRegistry: (...a: any[]) => findMock(...a) }))

import { requireRegistry, registryFailure } from './routeAccess'
import { RegistryError } from './http'

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  findMock.mockReset().mockResolvedValue({ id: 'g1' })
})

describe('requireRegistry', () => {
  it('permission, tenant, then the registry of that tenant', async () => {
    expect(await requireRegistry('g1', 'k8s.view')).toEqual({ ok: true, tenantId: 't1', row: { id: 'g1' } })
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(findMock).toHaveBeenCalledWith('t1', 'g1')
  })
  it('each refusal answers', async () => {
    permMock.mockResolvedValueOnce(new Response('x', { status: 403 }))
    expect((await requireRegistry('g1', 'k8s.view')).response?.status).toBe(403)
    tenantMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 401 }) })
    expect((await requireRegistry('g1', 'k8s.view')).response?.status).toBe(401)
    findMock.mockResolvedValueOnce(null)
    expect((await requireRegistry('g1', 'k8s.view')).response?.status).toBe(404)
  })
})

describe('registryFailure', () => {
  it('maps registry errors and rethrows the rest', async () => {
    const r = registryFailure(new RegistryError('tls', 'x'))
    expect(r.status).toBe(502)
    expect(await r.json()).toEqual({ error: 'tls' })
    expect(() => registryFailure(new Error('boom'))).toThrow('boom')
  })
})
