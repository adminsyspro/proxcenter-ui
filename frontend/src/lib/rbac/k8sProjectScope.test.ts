/**
 * Kubernetes project scope, MOCK-based like storageScope.test.ts: a
 * `k8s_project` grant carries Kubernetes rights only, never opens a whole
 * cluster, and gives the namespaces of its projects of one cluster.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  prisma: {
    rbacUserRole: { findFirst: vi.fn(), findMany: vi.fn() },
    rbacUserPermission: { findMany: vi.fn() },
    kubernetesProject: { findMany: vi.fn() },
  } as any,
}))

vi.mock('@/lib/db/prisma', () => ({ prisma: m.prisma }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: vi.fn(), rejectionToResponse: vi.fn() }))
vi.mock('@/lib/cache/vmMetaCache', () => ({ resolveVmMeta: vi.fn() }))
vi.mock('@/lib/cache/inventoryCache', () => ({ getTenantInventoriesFromCache: vi.fn() }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default' }))

import {
  checkGrants, confineKubernetes, K8S_PROJECT_SCOPE, kubernetesClusterPerimeter, kubernetesNamespaceScope, kubernetesScopeAllows,
} from './index'
import { kubernetesClusterTargetError, scopeBreadth, validateAssignmentScope } from './scope-validation'

type Grant = { permissions: string[]; scopeType: string; scopeTarget?: string | null }

function grantRoles(grants: Grant[]) {
  m.prisma.rbacUserRole.findMany.mockResolvedValue(grants.map(g => ({
    scopeType: g.scopeType,
    scopeTarget: g.scopeTarget ?? null,
    role: { defaultScopes: null, permissions: g.permissions.map(name => ({ permission: { name } })) },
  })))
}

const session = { kind: 'session', userId: 'u1', tenantId: 't1' } as any

beforeEach(() => {
  vi.clearAllMocks()
  m.prisma.rbacUserRole.findFirst.mockResolvedValue(null)
  m.prisma.rbacUserPermission.findMany.mockResolvedValue([])
  m.prisma.kubernetesProject.findMany.mockResolvedValue([])
})

describe('the k8s_project scope', () => {
  it('carries Kubernetes rights only, and never opens a whole cluster nor the tenant', () => {
    expect(kubernetesScopeAllows(K8S_PROJECT_SCOPE, 'k8s.manage')).toBe(true)
    expect(kubernetesScopeAllows(K8S_PROJECT_SCOPE, 'vm.view')).toBe(false)
    const g = { scopeType: K8S_PROJECT_SCOPE, scopeTarget: 'p1', permissions: new Set(['k8s.manage', 'vm.view']) }
    confineKubernetes(g)
    expect([...g.permissions]).toEqual(['k8s.manage'])
    const grants = { superAdmin: false, byScope: [g] }
    expect(checkGrants(grants, 'k8s.manage', 'k8sCluster', 'cl-a')).toBe(false)
    expect(checkGrants(grants, 'k8s.manage', 'k8sTenant', 'tenant')).toBe(false)
  })

  it('is an assignment scope with a target, as narrow as a guest', () => {
    expect(validateAssignmentScope('k8s_project', 'p1')).toEqual({ ok: true, scopeType: 'k8s_project', scopeTarget: 'p1' })
    expect(validateAssignmentScope('k8s_project', '').ok).toBe(false)
    expect(scopeBreadth('k8s_project')).toBeLessThan(scopeBreadth('k8s_cluster'))
  })

  it('must name a project of the tenant the assignment is written in', async () => {
    const findFirst = vi.fn()
    m.prisma.kubernetesProject.findFirst = findFirst
    findFirst.mockResolvedValueOnce({ id: 'p1' })
    expect(await kubernetesClusterTargetError('k8s_project', 'p1', 't1')).toBeNull()
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'p1', tenantId: 't1' }, select: { id: true } })
    findFirst.mockResolvedValueOnce(null)
    expect(await kubernetesClusterTargetError('k8s_project', 'p-other', 't1')).toBe('Kubernetes project not found in this tenant')
  })
})

describe('kubernetesNamespaceScope', () => {
  it('every namespace for a grant on the whole cluster, a global one or a token', async () => {
    grantRoles([{ scopeType: 'k8s_cluster', scopeTarget: 'cl-a', permissions: ['k8s.view'] }])
    expect(await kubernetesNamespaceScope(session, 'k8s.view', 'cl-a')).toEqual({ all: true })
    grantRoles([{ scopeType: 'global', permissions: ['k8s.view'] }])
    expect(await kubernetesNamespaceScope(session, 'k8s.view', 'cl-z')).toEqual({ all: true })
    const token = { kind: 'token', tenantId: 't1', permissions: ['k8s.view'] } as any
    expect(await kubernetesNamespaceScope(token, 'k8s.view', 'cl-a')).toEqual({ all: true })
    expect(await kubernetesNamespaceScope(token, 'k8s.manage', 'cl-a')).toEqual({ all: false, namespaces: new Set(), projects: [] })
  })

  it('the namespaces of the projects of that cluster its project grants name, per permission', async () => {
    grantRoles([
      { scopeType: 'k8s_project', scopeTarget: 'p1', permissions: ['k8s.view', 'k8s.manage'] },
      { scopeType: 'k8s_project', scopeTarget: 'p2', permissions: ['k8s.view'] },
      { scopeType: 'k8s_cluster', scopeTarget: 'cl-b', permissions: ['k8s.manage'] },
    ])
    m.prisma.kubernetesProject.findMany.mockResolvedValue([
      { id: 'p1', name: 'web', namespaces: [{ namespace: 'web-prod' }, { namespace: 'web-dev' }] },
    ])
    const r = await kubernetesNamespaceScope(session, 'k8s.manage', 'cl-a')
    expect(r).toEqual({ all: false, namespaces: new Set(['web-prod', 'web-dev']), projects: [{ id: 'p1', name: 'web' }] })
    expect(m.prisma.kubernetesProject.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['p1'] }, tenantId: 't1', clusterId: 'cl-a' },
    }))
  })

  it('nothing without a grant carrying the permission', async () => {
    grantRoles([{ scopeType: 'k8s_project', scopeTarget: 'p1', permissions: ['k8s.view'] }])
    expect(await kubernetesNamespaceScope(session, 'k8s.exec', 'cl-a')).toEqual({ all: false, namespaces: new Set(), projects: [] })
    expect(m.prisma.kubernetesProject.findMany).not.toHaveBeenCalled()
  })
})

describe('kubernetesClusterPerimeter and projects', () => {
  it('names the clusters of the projects only when asked: never for a cluster-wide read', async () => {
    grantRoles([
      { scopeType: 'k8s_cluster', scopeTarget: 'cl-a', permissions: ['k8s.view'] },
      { scopeType: 'k8s_project', scopeTarget: 'p1', permissions: ['k8s.view'] },
    ])
    m.prisma.kubernetesProject.findMany.mockResolvedValue([{ clusterId: 'cl-b' }])
    expect(await kubernetesClusterPerimeter(session, 'k8s.view')).toEqual({ all: false, clusters: new Set(['cl-a']) })
    expect(m.prisma.kubernetesProject.findMany).not.toHaveBeenCalled()
    expect(await kubernetesClusterPerimeter(session, 'k8s.view', undefined, { projects: true })).toEqual({ all: false, clusters: new Set(['cl-a', 'cl-b']) })
    expect(m.prisma.kubernetesProject.findMany).toHaveBeenCalledWith({ where: { id: { in: ['p1'] }, tenantId: 't1' }, select: { clusterId: true } })
  })
})
