import { beforeEach, describe, expect, it, vi } from 'vitest'

const clusterPerm = vi.fn()
const principal = vi.fn()
const nsScope = vi.fn()
const feature = vi.fn()
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => clusterPerm(...a) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => principal() }))
vi.mock('@/lib/rbac', () => ({ kubernetesNamespaceScope: (...a: unknown[]) => nsScope(...a) }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ requireFeature: (...a: unknown[]) => feature(...a) }))

import { namespaceInScope, requireK8sNamespaceScope } from './namespaceScope'

const session = { kind: 'session', userId: 'u1', tenantId: 't1' }
const member = { all: false as const, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] }
const denied = new Response(null, { status: 403 })

beforeEach(() => {
  clusterPerm.mockReset().mockResolvedValue(denied)
  principal.mockReset().mockResolvedValue({ ok: true, principal: session })
  nsScope.mockReset().mockResolvedValue(member)
  feature.mockReset().mockResolvedValue(null)
})

describe('requireK8sNamespaceScope', () => {
  it('reads the whole cluster with the right on it, without looking at projects', async () => {
    clusterPerm.mockResolvedValue(null)
    expect(await requireK8sNamespaceScope('k8s.view', 'c1')).toEqual({ scope: { all: true } })
    expect(clusterPerm).toHaveBeenCalledWith('k8s.view', 'c1')
    expect(nsScope).not.toHaveBeenCalled()
  })

  it('gives a project member the namespaces of its projects of that cluster', async () => {
    const r = await requireK8sNamespaceScope('k8s.manage', 'c1')
    expect(r.scope).toBe(member)
    expect(nsScope).toHaveBeenCalledWith(session, 'k8s.manage', 'c1')
  })

  it('keeps the refusal for no project, a token, a session to enroll, another status, or an error', async () => {
    nsScope.mockResolvedValue({ all: false, namespaces: new Set(), projects: [] })
    expect((await requireK8sNamespaceScope('k8s.view', 'c1')).response).toBe(denied)
    nsScope.mockResolvedValue(member)
    principal.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 't1' } })
    expect((await requireK8sNamespaceScope('k8s.view', 'c1')).response).toBe(denied)
    principal.mockResolvedValue({ ok: true, principal: { ...session, mustEnroll2fa: true } })
    expect((await requireK8sNamespaceScope('k8s.view', 'c1')).response).toBe(denied)
    principal.mockResolvedValue({ ok: false })
    expect((await requireK8sNamespaceScope('k8s.view', 'c1')).response).toBe(denied)
    principal.mockResolvedValue({ ok: true, principal: session })
    nsScope.mockRejectedValue(new Error('db down'))
    expect((await requireK8sNamespaceScope('k8s.view', 'c1')).response).toBe(denied)
    const unauthenticated = new Response(null, { status: 401 })
    clusterPerm.mockResolvedValue(unauthenticated)
    expect((await requireK8sNamespaceScope('k8s.view', 'c1')).response).toBe(unauthenticated)
  })

  it('never lets a project stand in for the licence', async () => {
    const unlicensed = new Response(null, { status: 403 })
    feature.mockResolvedValue(unlicensed)
    expect((await requireK8sNamespaceScope('k8s.view', 'c1')).response).toBe(unlicensed)
  })
})

describe('namespaceInScope', () => {
  it('holds every namespace for the whole cluster, else the scope only', () => {
    expect(namespaceInScope({ all: true }, 'anything')).toBe(true)
    expect(namespaceInScope(member, 'web-prod')).toBe(true)
    expect(namespaceInScope(member, 'kube-system')).toBe(false)
    expect(namespaceInScope(member, undefined)).toBe(false)
    expect(namespaceInScope(member, '')).toBe(false)
  })
})
