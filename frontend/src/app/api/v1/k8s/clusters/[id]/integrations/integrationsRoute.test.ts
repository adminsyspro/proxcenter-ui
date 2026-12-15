import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ access: vi.fn(), all: vi.fn(), project: vi.fn() }))
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, h: unknown) => h }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/helm/routeAccess', () => ({
  requireHelmCluster: (...a: unknown[]) => m.access(...a),
  readFailure: (code: string) => new Response(JSON.stringify({ error: code }), { status: 502 }),
}))
vi.mock('@/lib/k8s/server/integrations', () => ({ detectIntegrations: (...a: unknown[]) => m.all(...a), detectProjectIntegrations: (...a: unknown[]) => m.project(...a) }))

const get = async () => callRoute((await import('./route')).GET, { params: { id: 'c1' } })
const all = { trivy: true, opencost: true, hubble: false, istio: false, kyverno: true }
const member = { trivy: false, opencost: false, hubble: false, istio: false, kyverno: true }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.all.mockResolvedValue({ ok: true, value: all })
  m.project.mockResolvedValue({ ok: true, value: member })
})

describe('GET integrations', () => {
  it('tells whoever sees the whole cluster every component it runs', async () => {
    m.access.mockResolvedValue({ ok: true, input: { clusterId: 'c1' }, scope: { all: true } })
    expect(await readJson(await get())).toEqual(all)
    expect(m.access).toHaveBeenCalledWith('c1', 'k8s.view', { projects: true })
    expect(m.project).not.toHaveBeenCalled()
  })

  it('tells a project member only whether Kyverno runs', async () => {
    m.access.mockResolvedValue({ ok: true, input: { clusterId: 'c1' }, scope: { all: false, namespaces: new Set(['web']) } })
    expect(await readJson(await get())).toEqual(member)
    expect(m.all).not.toHaveBeenCalled()
  })

  it('stops at the refusal, and says a read that failed', async () => {
    m.access.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await get()).status).toBe(403)
    m.access.mockResolvedValue({ ok: true, input: { clusterId: 'c1' }, scope: { all: true } })
    m.all.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect((await get()).status).toBe(502)
  })
})
