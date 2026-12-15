import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { defaultSettings } from '@/lib/k8s/policies/catalog'

const m = vi.hoisted(() => ({
  access: vi.fn(), manage: vi.fn(), bricks: vi.fn(), list: vi.fn(), read: vi.fn(), settings: vi.fn(), exposure: vi.fn(),
  apply: vi.fn(), brick: vi.fn(), audit: vi.fn(), principal: vi.fn(),
}))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/helm/routeAccess', () => ({
  requireHelmCluster: (...a: unknown[]) => m.access(...a),
  readFailure: (code: string) => new Response(JSON.stringify({ error: code }), { status: code === 'forbidden' ? 403 : 502 }),
}))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => m.manage(...a) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => m.principal() }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))
vi.mock('@/lib/k8s/infra/repo', () => ({ getBricks: (...a: unknown[]) => m.bricks(...a) }))
vi.mock('@/lib/k8s/policies/cluster', () => ({ listPolicies: (...a: unknown[]) => m.list(...a), readViolations: (...a: unknown[]) => m.read(...a) }))
vi.mock('@/lib/k8s/policies/settings', () => ({
  getPolicySettings: (...a: unknown[]) => m.settings(...a), applyPolicySettings: (...a: unknown[]) => m.apply(...a), kyvernoBrick: (...a: unknown[]) => m.brick(...a),
}))
vi.mock('@/lib/k8s/projects/exposure', () => ({ getMemberExposure: (...a: unknown[]) => m.exposure(...a) }))

const params = { id: 'c1' }
const granted = (scope: unknown = { all: true }) => ({ ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'lab', input: { clusterId: 'c1' }, scope })
const violation = { policy: 'pxc-disallow-latest', rule: 'disallow-latest', result: 'fail', message: 'x', namespace: 'a', kind: 'Pod', name: 'p', apiVersion: 'v1' }
const get = async () => callRoute((await import('./route')).GET, { params })
const put = async (body: unknown) => callRoute((await import('./route')).PUT, { params, method: 'PUT', body: body as Record<string, unknown> })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.access.mockResolvedValue(granted())
  m.manage.mockResolvedValue(null)
  m.bricks.mockResolvedValue([{ brick: 'kyverno', status: 'installed', version: '3.10.0', options: { replicas: 3, mirror: 'harbor.lab/kv' } }])
  m.list.mockResolvedValue({ ok: true, value: { ours: { 'disallow-latest': { name: 'pxc-disallow-latest', ready: true, actions: ['Audit'] } }, external: [], truncated: false } })
  m.read.mockResolvedValue({ ok: true, value: { violations: [violation], truncated: false, readAt: 'now' } })
  m.settings.mockResolvedValue(defaultSettings())
  m.exposure.mockResolvedValue({ nodePort: false, loadBalancer: true })
  m.brick.mockResolvedValue({ installed: true, replicas: 3 })
  m.apply.mockResolvedValue({ ok: true, applied: ['disallow-latest'], removed: [] })
  m.principal.mockResolvedValue({ ok: true, principal: { userId: 'u1' } })
  m.audit.mockResolvedValue('a1')
})

describe('GET policies', () => {
  it('reads ProxCenter\'s Kyverno, its rules, their state and the resources in violation of each', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toMatchObject({
      presence: 'proxcenter', brick: { status: 'installed', version: '3.10.0', replicas: 3, mirror: 'harbor.lab/kv' },
      exposure: { nodePort: false, loadBalancer: true }, counts: { 'disallow-latest': 1 }, violationCount: 1, reportsError: null, canManage: true,
    })
    expect(m.access).toHaveBeenCalledWith('c1', 'k8s.view')
    expect(m.read).toHaveBeenCalledWith({ clusterId: 'c1' }, { all: true })
  })

  it('says a Kyverno installed elsewhere: read only, its reports shown', async () => {
    m.bricks.mockResolvedValue([])
    expect(await readJson(await get())).toMatchObject({ presence: 'foreign', brick: null, canManage: false })
  })

  it('says no Kyverno when its kinds are not served, without reading reports', async () => {
    m.list.mockResolvedValue({ ok: false, errorCode: 'not_found' })
    expect(await readJson(await get())).toMatchObject({ presence: 'absent', counts: {}, violationCount: 0 })
    expect(m.read).not.toHaveBeenCalled()
  })

  it('shows the rules without counts when the reports cannot be read, and fails when the policies cannot', async () => {
    m.read.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    expect(await readJson(await get())).toMatchObject({ counts: {}, reportsError: 'forbidden' })
    m.list.mockResolvedValue({ ok: false, errorCode: 'unreachable' })
    expect((await get()).status).toBe(502)
  })

  it('stops at the access refusal; a reader cannot manage', async () => {
    m.access.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await get()).status).toBe(403)
    m.access.mockResolvedValue(granted())
    m.manage.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await readJson(await get())).toMatchObject({ canManage: false })
  })
})

describe('PUT policies', () => {
  const body = () => {
    const s = defaultSettings()
    s.rules['disallow-latest'] = { enabled: true, mode: 'Enforce', params: {}, excluded: [] }
    return s
  }

  it('writes the rules with k8s.manage on the whole cluster and audits what changed', async () => {
    const res = await put(body())
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ applied: ['disallow-latest'], removed: [] })
    expect(m.access).toHaveBeenCalledWith('c1', 'k8s.manage')
    expect(m.apply).toHaveBeenCalledWith('t1', 'c1', { clusterId: 'c1' }, expect.objectContaining({ failClosed: false }), 'u1', 3)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update', resourceType: 'kubernetesPolicies', resourceId: 'c1', status: 'success',
      details: expect.objectContaining({ changed: ['disallow-latest'], rules: { 'disallow-latest': expect.objectContaining({ mode: 'Enforce' }) } }),
    }))
  })

  it('refuses a body that is not settings before anything else', async () => {
    expect((await put({ rules: { nope: {} } })).status).toBe(400)
    expect(m.access).not.toHaveBeenCalled()
  })

  it('writes only on ProxCenter\'s Kyverno', async () => {
    m.brick.mockResolvedValue({ installed: false, replicas: 1 })
    const res = await put(body())
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'kyverno_not_installed' })
    expect(m.apply).not.toHaveBeenCalled()
  })

  it('answers a refusal with its code and audits it', async () => {
    m.apply.mockResolvedValue({ ok: false, refusal: { code: 'identity_unknown', rule: 'service-exposure' } })
    let res = await put(body())
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'identity_unknown', rule: 'service-exposure' })
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: expect.objectContaining({ error: 'identity_unknown', rule: 'service-exposure' }) }))
    m.apply.mockResolvedValue({ ok: false, refusal: { code: 'cluster', errorCode: 'forbidden' } })
    res = await put(body())
    expect(res.status).toBe(502)
    m.access.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await put(body())).status).toBe(403)
  })
})

describe('GET policies/violations', () => {
  const getViolations = async () => callRoute((await import('./violations/route')).GET, { params })

  it('reads the whole cluster for whoever sees it all', async () => {
    const res = await getViolations()
    expect(await readJson(res)).toEqual({ violations: [violation], truncated: false, readAt: 'now', scope: 'cluster' })
    expect(m.access).toHaveBeenCalledWith('c1', 'k8s.view', { projects: true })
  })

  it('keeps a project member to its namespaces', async () => {
    const scope = { all: false, namespaces: new Set(['a']) }
    m.access.mockResolvedValue(granted(scope))
    expect(await readJson(await getViolations())).toMatchObject({ scope: 'projects' })
    expect(m.read).toHaveBeenCalledWith({ clusterId: 'c1' }, scope)
  })

  it('answers a failed read and a refusal', async () => {
    m.read.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    expect((await getViolations()).status).toBe(403)
    m.access.mockResolvedValue({ ok: false, response: new Response(null, { status: 401 }) })
    expect((await getViolations()).status).toBe(401)
  })
})
