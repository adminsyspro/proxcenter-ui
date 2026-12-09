import { describe, expect, it, vi } from 'vitest'

const nsScope = vi.fn()
vi.mock('@/lib/rbac', () => ({
  PERMISSIONS: { K8S_MANAGE: 'k8s.manage', K8S_EXEC: 'k8s.exec', K8S_NAMESPACES: 'k8s.namespaces' },
  kubernetesNamespaceScope: (...a: unknown[]) => nsScope(...a),
}))

import { projectAccess } from './access'

const principal = { kind: 'session', userId: 'u1', tenantId: 't1' } as any

describe('projectAccess', () => {
  it('everything, unlisted, for a caller who views the whole cluster', async () => {
    expect(await projectAccess(principal, 'c1', { all: true })).toEqual({ all: true, view: null, manage: null, exec: null, namespaceProjects: null })
    expect(nsScope).not.toHaveBeenCalled()
  })

  it('a project member\'s namespaces per permission, and the projects it owns', async () => {
    nsScope.mockImplementation(async (_p: unknown, perm: string) => ({
      'k8s.manage': { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] },
      'k8s.exec': { all: false, namespaces: new Set(), projects: [] },
      'k8s.namespaces': { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] },
    } as Record<string, unknown>)[perm])
    const view = { all: false as const, namespaces: new Set(['web-prod', 'api']), projects: [] }
    expect(await projectAccess(principal, 'c1', view)).toEqual({ all: false, view: ['api', 'web-prod'], manage: ['web-prod'], exec: [], namespaceProjects: ['p1'] })
  })
})
