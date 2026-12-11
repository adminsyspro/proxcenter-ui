import { describe, it, expect, vi, beforeEach } from 'vitest'

const checkPermissionMock = vi.fn()
const perimeterMock = vi.fn()
const principalMock = vi.fn()

vi.mock('@/lib/rbac', () => ({
  checkPermission: (...a: any[]) => checkPermissionMock(...a),
  kubernetesClusterPerimeter: (...a: any[]) => perimeterMock(...a),
  PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_PROVISION: 'k8s.provision' },
}))
vi.mock('@/lib/auth/principal', () => ({
  getPrincipal: (...a: any[]) => principalMock(...a),
  rejectionToResponse: (r: { status: number }) => new Response(null, { status: r.status }),
}))

import { _impl } from '@/lib/auth/requireEnterprise'
import { inPerimeter, k8sClusterPerimeter, requireK8sClusterPermission, requireK8sPermission, requireK8sSharedPermission, requireK8sTenantPermission } from './requireK8sPermission'
import { requireK8sProvision } from './requireK8sProvision'

const license = (over: Record<string, unknown>) =>
  vi.spyOn(_impl, 'getServerLicense').mockResolvedValue({
    enterprise: false, edition: 'community', licensed: false, expired: false, features: [], options: [], ...over,
  } as any)

beforeEach(() => {
  vi.restoreAllMocks()
  checkPermissionMock.mockReset().mockResolvedValue(null)
})

// Kubernetes is the ProxCenter Kubernetes add-on: an Enterprise license with the option.
const withK8s = { options: ['kubernetes'], optionQuantities: { kubernetes: 10 } }

describe('requireK8sPermission', () => {
  it('Enterprise with the add-on: the RBAC permission decides', async () => {
    license({ enterprise: true, edition: 'enterprise', licensed: true, ...withK8s })
    expect(await requireK8sPermission('k8s.view')).toBeNull()
    expect(checkPermissionMock).toHaveBeenCalledWith('k8s.view', 'global')
    const denial = new Response('no', { status: 403 })
    checkPermissionMock.mockResolvedValue(denial)
    expect(await requireK8sPermission('k8s.view')).toBe(denial)
  })
  it('Enterprise Plus with the add-on too', async () => {
    license({ enterprise: true, edition: 'enterprise_plus', licensed: true, ...withK8s })
    expect(await requireK8sPermission('k8s.view')).toBeNull()
  })
  it('Enterprise without the add-on: 403, reads included, without asking RBAC', async () => {
    license({ enterprise: true, edition: 'enterprise_plus', licensed: true })
    const r = await requireK8sPermission('k8s.view')
    expect(r?.status).toBe(403)
    expect(await r?.json()).toEqual({ error: 'Feature not licensed', feature: 'kubernetes' })
    expect(checkPermissionMock).not.toHaveBeenCalled()
  })
  it('Community: 403 for everyone, super-admins included, without asking RBAC', async () => {
    license({})
    const r = await requireK8sPermission('k8s.view')
    expect(r?.status).toBe(403)
    expect(await r?.json()).toEqual({ error: 'Feature not licensed', feature: 'kubernetes' })
    expect(checkPermissionMock).not.toHaveBeenCalled()
  })
  it('an expired Enterprise licence is refused', async () => {
    license({ enterprise: false, edition: 'enterprise', licensed: true, expired: true })
    expect((await requireK8sPermission('k8s.view'))?.status).toBe(403)
  })
})

describe('requireK8sProvision', () => {
  it('asks for k8s.provision on Enterprise with the add-on', async () => {
    license({ enterprise: true, edition: 'enterprise', licensed: true, ...withK8s })
    expect(await requireK8sProvision()).toBeNull()
    // Deploying or destroying cluster VMs acts on the tenant's Proxmox estate: a global grant only.
    expect(checkPermissionMock).toHaveBeenCalledWith('k8s.provision', 'k8sTenant', 'tenant')
  })
  it('refuses on Community', async () => {
    license({})
    expect((await requireK8sProvision())?.status).toBe(403)
    expect(checkPermissionMock).not.toHaveBeenCalled()
  })
})

describe('cluster, tenant and shared guards', () => {
  beforeEach(() => { license({ enterprise: true, edition: 'enterprise', licensed: true, ...withK8s }) })

  it('checks a cluster route on that cluster', async () => {
    expect(await requireK8sClusterPermission('k8s.manage', 'cl-a')).toBeNull()
    expect(checkPermissionMock).toHaveBeenCalledWith('k8s.manage', 'k8sCluster', 'cl-a')
  })

  it('checks a tenant-wide route on the tenant, and a shared object by its right', async () => {
    await requireK8sTenantPermission('k8s.manage')
    expect(checkPermissionMock).toHaveBeenLastCalledWith('k8s.manage', 'k8sTenant', 'tenant')
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1' } })
    perimeterMock.mockResolvedValue({ all: false, clusters: new Set(['cl-a']) })
    expect(await requireK8sSharedPermission('k8s.view')).toBeNull()
    expect(checkPermissionMock).toHaveBeenLastCalledWith('k8s.view', 'global')
    await requireK8sSharedPermission('k8s.manage')
    expect(checkPermissionMock).toHaveBeenLastCalledWith('k8s.manage', 'k8sTenant', 'tenant')
  })

  it('keeps the shared objects from a project member, who views namespaces and no cluster', async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1' } })
    // Its projects are not counted: the perimeter is asked without them.
    perimeterMock.mockResolvedValue({ all: false, clusters: new Set() })
    expect((await requireK8sSharedPermission('k8s.view'))?.status).toBe(403)
    expect(perimeterMock.mock.calls.at(-1)?.[3]).toEqual({})
    perimeterMock.mockResolvedValue({ all: true })
    expect(await requireK8sSharedPermission('k8s.view')).toBeNull()
  })

  it('refuses every guard on Community', async () => {
    license({})
    for (const r of [await requireK8sClusterPermission('k8s.view', 'cl-a'), await requireK8sTenantPermission('k8s.manage')]) expect(r?.status).toBe(403)
    expect(checkPermissionMock).not.toHaveBeenCalled()
  })

  it('reads the perimeter of the caller, and refuses when it cannot be resolved', async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 't1' } })
    perimeterMock.mockResolvedValue({ all: false, clusters: new Set(['cl-a']) })
    const p = await k8sClusterPerimeter('k8s.view')
    expect(perimeterMock).toHaveBeenCalledWith({ kind: 'session', userId: 'u1', tenantId: 't1' }, 'k8s.view', undefined, {})
    await k8sClusterPerimeter('k8s.view', { projects: true })
    expect(perimeterMock).toHaveBeenLastCalledWith({ kind: 'session', userId: 'u1', tenantId: 't1' }, 'k8s.view', undefined, { projects: true })
    expect('response' in p).toBe(false)
    if (!('response' in p)) {
      expect(inPerimeter(p, 'cl-a')).toBe(true)
      expect(inPerimeter(p, 'cl-b')).toBe(false)
    }
    expect(inPerimeter({ all: true }, 'cl-b')).toBe(true)
    principalMock.mockResolvedValue({ ok: false, rejection: { status: 401, body: {} } })
    const refused = await k8sClusterPerimeter('k8s.view')
    expect('response' in refused && refused.response.status).toBe(401)
  })
})

