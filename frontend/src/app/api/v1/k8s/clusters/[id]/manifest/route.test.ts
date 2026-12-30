import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const readMock = vi.fn()
const applyMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
const scopeMock = vi.fn()
vi.mock('@/lib/k8s/namespaceScope', () => ({
  requireK8sNamespaceScope: (...a: any[]) => scopeMock(...a),
  namespaceInScope: (s: any, ns: string) => s.all || s.namespaces.has(ns),
}))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/manifest', () => ({ readManifest: (...a: any[]) => readMock(...a), applyManifest: (...a: any[]) => applyMock(...a) }))
const memberMock = vi.fn()
vi.mock('@/lib/k8s/projects/memberApply', () => ({ memberApplyOf: (...a: any[]) => memberMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

const params = { id: 'c1' }
const get = async (q: Record<string, string>) => callRoute((await import('./route')).GET, { params, searchParams: q })
const post = async (b: Record<string, unknown>) => callRoute((await import('./route')).POST, { params, body: b })

beforeEach(() => {
  scopeMock.mockReset().mockImplementation(async (p: unknown) => {
    const denied = await permMock(p)
    return denied ? { response: denied } : { scope: { all: true } }
  })
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  readMock.mockReset().mockResolvedValue({ ok: true, value: { yaml: 'kind: Deployment\n' } })
  applyMock.mockReset().mockResolvedValue({ ok: true, value: { results: [{ apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web', action: 'update' }] } })
  auditMock.mockReset().mockResolvedValue('a1')
  memberMock.mockReset()
})

describe('GET manifest', () => {
  it('gives the YAML to edit with k8s.manage, and audits reading a Secret only', async () => {
    const res = await get({ kind: 'deployment', namespace: 'shop', name: 'web' })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ yaml: 'kind: Deployment\n' })
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(auditMock).not.toHaveBeenCalled()
    await get({ kind: 'secret', namespace: 'shop', name: 'db' })
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'read', resourceType: 'kubernetesSecret', resourceId: 'c1/shop/db', status: 'success' }))
  })

  it('refuses without the permission, a missing name, a cluster of another tenant', async () => {
    permMock.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await get({ kind: 'secret', namespace: 'shop', name: 'db' })).status).toBe(403)
    expect(readMock).not.toHaveBeenCalled()
    expect((await get({ kind: 'deployment' })).status).toBe(400)
    getWithCredMock.mockResolvedValue(null)
    expect((await get({ kind: 'deployment', name: 'web' })).status).toBe(404)
  })
})

describe('POST manifest', () => {
  it('runs a dry run by default and audits nothing', async () => {
    const res = await post({ yaml: 'x', mode: 'edit', expect: { kind: 'Deployment', namespace: 'shop', name: 'web' } })
    expect(res.status).toBe(200)
    expect(applyMock).toHaveBeenCalledWith({ clusterId: 'c1' }, 'x', { mode: 'edit', dryRun: true, namespace: undefined, expect: { kind: 'Deployment', namespace: 'shop', name: 'web' } })
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('applies with dryRun false and audits each object written', async () => {
    await post({ yaml: 'x', mode: 'import', dryRun: false, namespace: 'shop' })
    expect(applyMock).toHaveBeenCalledWith({ clusterId: 'c1' }, 'x', expect.objectContaining({ mode: 'import', dryRun: false, namespace: 'shop' }))
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'update', resourceType: 'kubernetesResource', resourceId: 'c1/shop/Deployment/web', status: 'success' }))
    // With k8s.manage on the whole cluster ProxCenter's credential applies: no member, nobody acted as.
    expect(applyMock.mock.calls[0][2].member).toBeUndefined()
    expect(memberMock).not.toHaveBeenCalled()
    expect(auditMock.mock.calls[0][0].details).toMatchObject({ source: 'yaml' })
    expect(auditMock.mock.calls[0][0].details.actingAs).toBeUndefined()
  })

  it('records that the YAML came from the deployment form, and nothing else as a source', async () => {
    await post({ yaml: 'x', mode: 'import', dryRun: false, source: 'form' })
    expect(auditMock.mock.calls[0][0].details).toMatchObject({ source: 'form', mode: 'import' })
    auditMock.mockClear()
    await post({ yaml: 'x', mode: 'import', dryRun: false, source: 'anything else' })
    expect(auditMock.mock.calls[0][0].details.source).toBe('yaml')
  })

  it('says why YAML is refused, and refuses a body that is not a request', async () => {
    applyMock.mockResolvedValue({ ok: false, errorCode: 'invalid_yaml', message: 'bad indentation' })
    const res = await post({ yaml: 'x', mode: 'import' })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_yaml', message: 'bad indentation' })
    expect((await post({ yaml: 'x', mode: 'nope' })).status).toBe(400)
  })
})

describe('YAML as a project member', () => {
  beforeEach(() => { scopeMock.mockResolvedValue({ scope: { all: false, namespaces: new Set(['web-prod']), projects: [{ id: 'p1', name: 'web' }] } }) })

  it('reads the YAML of a namespaced object of its namespaces only', async () => {
    readMock.mockResolvedValue({ ok: true, value: { yaml: 'x' } })
    expect((await get({ kind: 'deployment', namespace: 'web-prod', name: 'web' })).status).toBe(200)
    expect((await get({ kind: 'deployment', namespace: 'kube-system', name: 'coredns' })).status).toBe(403)
    expect((await get({ kind: 'node', name: 'n1' })).status).toBe(403)
    expect(readMock).toHaveBeenCalledTimes(1)
  })

  const MEMBER = { as: { user: 'proxcenter:user:dev@lab.test', groups: ['proxcenter:ns:web-prod:edit'] }, namespaces: new Set(['web-prod']), readOnly: new Set<string>(), exposures: new Set(['LoadBalancer']) }

  it('applies as the member, held to its namespaces: the dry run as the real apply', async () => {
    memberMock.mockResolvedValue({ ok: true, member: MEMBER })
    applyMock.mockResolvedValue({ ok: true, value: { results: [{ apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'web-prod', name: 'web', action: 'create' }] } })
    for (const dryRun of [true, false]) {
      applyMock.mockClear()
      await post({ yaml: 'x', mode: 'import', dryRun })
      expect(applyMock).toHaveBeenCalledWith({ clusterId: 'c1' }, 'x', expect.objectContaining({ dryRun, member: MEMBER }))
    }
    expect(memberMock).toHaveBeenCalledWith('t1', 'c1', expect.objectContaining({ all: false }))
    // The audit row says under which name the cluster saw the write.
    expect(auditMock).toHaveBeenCalledTimes(1)
    expect(auditMock.mock.calls[0][0]).toMatchObject({ action: 'create', details: { actingAs: 'proxcenter:user:dev@lab.test', source: 'yaml' } })
    applyMock.mockResolvedValue({ ok: false, errorCode: 'out_of_project', message: 'ClusterRoleBinding/x' })
    const refused = await post({ yaml: 'x', mode: 'import' })
    expect(refused.status).toBe(403)
    expect(await readJson(refused)).toEqual({ error: 'out_of_project', message: 'ClusterRoleBinding/x' })
  })

  it.each([
    ['impersonation_off', 403], ['member_read_only', 403], ['no_rights', 403], ['too_many_namespaces', 403], ['bindings_failed', 502],
  ])('applies nothing, not even a dry run, when the member cannot act as itself (%s)', async (code, status) => {
    memberMock.mockResolvedValue({ ok: false, code, status })
    for (const dryRun of [true, false]) {
      const res = await post({ yaml: 'x', mode: 'import', dryRun })
      expect(res.status).toBe(status)
      expect(await readJson(res)).toEqual({ error: code })
    }
    expect(applyMock).not.toHaveBeenCalled()
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('refuses a caller that is not a signed-in user', async () => {
    memberMock.mockResolvedValue({ ok: false, code: 'not_a_session', status: 403 })
    const res = await post({ yaml: 'x', mode: 'import' })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'Permission denied: k8s.manage' })
    expect(applyMock).not.toHaveBeenCalled()
  })

  it.each(['read_only_namespace', 'service_type', 'pod_security'])('answers 403 with what the apply refused (%s)', async (errorCode) => {
    memberMock.mockResolvedValue({ ok: true, member: MEMBER })
    applyMock.mockResolvedValue({ ok: false, errorCode, message: 'Service/web: NodePort' })
    const res = await post({ yaml: 'x', mode: 'import' })
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: errorCode, message: 'Service/web: NodePort' })
  })
})
