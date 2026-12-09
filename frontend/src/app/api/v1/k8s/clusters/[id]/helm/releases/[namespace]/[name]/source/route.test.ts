import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { maskValue } from '@/lib/k8s/helm/redact'

const m = vi.hoisted(() => ({ perm: vi.fn(), tenant: vi.fn(), cluster: vi.fn(), config: vi.fn(), getSource: vi.fn() }))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => m.perm(...a), requireK8sClusterPermission: (p: unknown) => m.perm(p), requireK8sTenantPermission: (...a: any[]) => m.perm(...a), requireK8sSharedPermission: (...a: any[]) => m.perm(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => m.tenant(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/helm', () => ({ getHelmReleaseCurrent: (...a: any[]) => m.config(...a) }))
vi.mock('@/lib/k8s/helm/sourceRepo', () => ({ getReleaseSource: (...a: any[]) => m.getSource(...a) }))

import { GET } from './route'

const target = { id: 'c1', namespace: 'cache', name: 'redis' }
const SECRET = 'hunter22-real'

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.cluster.mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: {} })
  m.config.mockResolvedValue({ ok: true, value: { config: { replicaCount: 2, auth: { adminPassword: SECRET }, flag: 'yes' }, chartName: 'redis' } })
  m.getSource.mockResolvedValue(null)
})

describe('GET helm release source', () => {
  it('null when nothing is recorded, with k8s.view on the tenant cluster', async () => {
    const res = await callRoute(GET, { params: target })
    expect(res.status).toBe(200)
    expect((await readJson<any>(res)).source).toBeNull()
    expect(m.perm).toHaveBeenCalledWith('k8s.view')
    expect(m.getSource).toHaveBeenCalledWith('t1', 'c1', 'cache', 'redis')
  })

  it('the recorded source, and the user values masked: no occurrence of the real value', async () => {
    const source = { type: 'artifacthub', repo: 'bitnami', chart: 'redis' }
    m.getSource.mockResolvedValueOnce(source)
    const res = await callRoute(GET, { params: target })
    const json = await readJson<any>(res)
    expect(json.source).toEqual(source)
    expect(JSON.stringify(json)).not.toContain(SECRET)
    // The mask is written quoted so that it reads back as a string; a string
    // Helm 1.1 would read as a boolean stays quoted too.
    expect(json.values).toContain(`adminPassword: "${maskValue(SECRET)}"`)
    expect(json.values).toContain('replicaCount: 2')
    expect(json.values).toMatch(/flag: "yes"/)
  })

  it('a recorded chart other than the one the release runs: null, the values still served', async () => {
    m.config.mockResolvedValueOnce({ ok: true, value: { config: { replicaCount: 2 }, chartName: 'grafana' } })
    m.getSource.mockResolvedValueOnce({ type: 'artifacthub', repo: 'bitnami', chart: 'nginx' })
    const json = await readJson<any>(await callRoute(GET, { params: { ...target, namespace: 'monitoring', name: 'grafana' } }))
    expect(json.source).toBeNull()
    expect(json.values).toContain('replicaCount: 2')
  })

  it('a recorded chart of the same name as the release runs: the source', async () => {
    const source = { type: 'artifacthub', repo: 'grafana-community', chart: 'grafana' }
    m.config.mockResolvedValueOnce({ ok: true, value: { config: {}, chartName: 'grafana' } })
    m.getSource.mockResolvedValueOnce(source)
    expect((await readJson<any>(await callRoute(GET, { params: { ...target, namespace: 'monitoring', name: 'grafana' } }))).source).toEqual(source)
  })

  it('a revision that names no chart: null', async () => {
    m.config.mockResolvedValueOnce({ ok: true, value: { config: {}, chartName: '' } })
    m.getSource.mockResolvedValueOnce({ type: 'artifacthub', repo: 'bitnami', chart: 'redis' })
    expect((await readJson<any>(await callRoute(GET, { params: target }))).source).toBeNull()
  })

  it('empty user values: an empty string', async () => {
    m.config.mockResolvedValueOnce({ ok: true, value: { config: {}, chartName: 'redis' } })
    expect((await readJson<any>(await callRoute(GET, { params: target }))).values).toBe('')
  })

  it('an unknown release: 404; a bad name: 400; a cluster of another tenant: 404', async () => {
    m.config.mockResolvedValueOnce({ ok: false, errorCode: 'not_found' })
    expect((await callRoute(GET, { params: target })).status).toBe(404)
    expect((await callRoute(GET, { params: { ...target, name: 'Bad' } })).status).toBe(400)
    m.cluster.mockResolvedValueOnce(null)
    expect((await callRoute(GET, { params: target })).status).toBe(404)
  })
})
