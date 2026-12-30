import { beforeEach, describe, expect, it, vi } from 'vitest'

const nsScope = vi.fn()
const m = vi.hoisted(() => ({ enabled: vi.fn(), grants: vi.fn() }))
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { K8S_MANAGE: 'k8s.manage', K8S_EXEC: 'k8s.exec', K8S_NAMESPACES: 'k8s.namespaces' },
  kubernetesNamespaceScope: (...a: unknown[]) => nsScope(...a),
}))
vi.mock('../relay/actAs', async (orig) => ({
  ...(await orig<typeof import('../relay/actAs')>()),
  impersonationEnabled: (...a: unknown[]) => m.enabled(...a),
}))
vi.mock('../userAccess/service', () => ({ rightsGrants: (...a: unknown[]) => m.grants(...a) }))

import { projectAccess } from './access'

const principal = { kind: 'session', userId: 'u1', userEmail: 'ann@example.com', tenantId: 't1' } as any
const all = { all: true as const }

const memberScopes = (perm: string) => ({
  'k8s.manage': { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] },
  'k8s.exec': { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] },
  'k8s.namespaces': { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] },
} as Record<string, unknown>)[perm]

beforeEach(() => {
  nsScope.mockReset()
  m.enabled.mockReset().mockResolvedValue(true)
  m.grants.mockReset().mockResolvedValue({ cluster: null, namespaces: { 'web-prod': 'admin', api: 'view' } })
})

describe('projectAccess', () => {
  it('everything, unlisted, and ProxCenter acting, for a caller who manages the whole cluster', async () => {
    nsScope.mockResolvedValue(all)
    expect(await projectAccess(principal, 'c1', all)).toEqual({ all: true, view: null, manage: null, exec: null, namespaceProjects: null, asSelf: null })
    expect(m.grants).not.toHaveBeenCalled()
  })

  it('a cluster-wide reader acts as itself: the console, no Helm write', async () => {
    nsScope.mockResolvedValue({ all: false, namespaces: new Set(), projects: [] })
    m.grants.mockResolvedValue({ cluster: 'view', namespaces: {} })
    expect((await projectAccess(principal, 'c1', all)).asSelf).toEqual({ console: true, helmWrite: [] })
  })

  it('a project member\'s namespaces per permission, the projects it owns, and where it writes as itself', async () => {
    nsScope.mockImplementation(async (_p: unknown, perm: string) => memberScopes(perm))
    const view = { all: false as const, namespaces: new Set(['web-prod', 'api']), projects: [] }
    expect(await projectAccess(principal, 'c1', view)).toEqual({
      all: false, view: ['api', 'web-prod'], manage: ['web-prod'], exec: ['web-prod'], namespaceProjects: ['p1'],
      asSelf: { console: true, helmWrite: ['web-prod'] },
    })
    expect(m.enabled).toHaveBeenCalledWith('t1', 'c1')
    expect(m.grants).toHaveBeenCalledWith('u1', 't1', 'c1')
  })

  it('nothing as itself while the cluster\'s relay is off, or without rights there', async () => {
    nsScope.mockImplementation(async (_p: unknown, perm: string) => memberScopes(perm))
    const view = { all: false as const, namespaces: new Set(['web-prod']), projects: [] }
    m.enabled.mockResolvedValue(false)
    expect((await projectAccess(principal, 'c1', view)).asSelf).toEqual({ console: false, helmWrite: [] })
    expect(m.grants).not.toHaveBeenCalled()
    m.enabled.mockResolvedValue(true)
    m.grants.mockResolvedValue({ cluster: null, namespaces: {} })
    expect((await projectAccess(principal, 'c1', view)).asSelf).toEqual({ console: false, helmWrite: [] })
  })

  it('nothing as itself for an API token', async () => {
    nsScope.mockImplementation(async (_p: unknown, perm: string) => memberScopes(perm))
    const view = { all: false as const, namespaces: new Set(['web-prod']), projects: [] }
    expect((await projectAccess({ ...principal, kind: 'token' }, 'c1', view)).asSelf).toEqual({ console: false, helmWrite: [] })
    expect(m.enabled).not.toHaveBeenCalled()
  })
})
