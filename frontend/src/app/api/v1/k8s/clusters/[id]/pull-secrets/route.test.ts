import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const getWithCredMock = vi.fn()
const findRegistryMock = vi.fn()
const applyMock = vi.fn()
const deleteMock = vi.fn()
const auditMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId, credentialVersion: a.credentialVersion }) }))
vi.mock('@/lib/k8s/registries/repository', () => ({
  findRegistry: (...a: any[]) => findRegistryMock(...a),
  connOf: (r: any) => ({ registryHost: r.registryHost, username: r.username, secret: r.secretEnc ? 's3cret' : null }),
}))
vi.mock('@/lib/k8s/server/registryOps', () => ({ applyPullSecret: (...a: any[]) => applyMock(...a), deletePullSecret: (...a: any[]) => deleteMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

const params = { id: 'c1' }
const body = { registryId: 'g1', namespace: 'shop', name: 'harbor-pull', serviceAccount: 'default' }

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  findRegistryMock.mockReset().mockResolvedValue({ id: 'g1', name: 'harbor', registryHost: 'harbor.lab', username: 'robot', secretEnc: 'enc' })
  applyMock.mockReset().mockResolvedValue({ ok: true, value: { created: true, serviceAccountUpdated: true } })
  auditMock.mockReset().mockResolvedValue('a1')
  deleteMock.mockReset().mockResolvedValue({ ok: true, value: { serviceAccounts: ['default'] } })
})

const post = async (b: Record<string, unknown>) => callRoute((await import('./route')).POST, { params, body: b })

describe('POST pull-secrets', () => {
  it('writes the secret for the registry host and audits it without the credential', async () => {
    const res = await post(body)
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ created: true, serviceAccountUpdated: true })
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    const [input, spec] = applyMock.mock.calls[0]
    expect(input).toEqual({ clusterId: 'c1', credentialVersion: 3 })
    expect(spec).toMatchObject({ namespace: 'shop', name: 'harbor-pull', registryName: 'harbor', registryId: 'g1', serviceAccount: 'default' })
    expect(JSON.parse(spec.dockerConfigJson).auths['harbor.lab'].password).toBe('s3cret')
    const row = auditMock.mock.calls[0][0]
    expect(row).toMatchObject({ action: 'create', resourceType: 'kubernetesPullSecret', resourceId: 'c1/shop/harbor-pull', status: 'success' })
    expect(JSON.stringify(row)).not.toContain('s3cret')
  })
  it('200 and an update row when the secret was replaced', async () => {
    applyMock.mockResolvedValueOnce({ ok: true, value: { created: false, serviceAccountUpdated: false } })
    const res = await post(body)
    expect(res.status).toBe(200)
    expect(auditMock.mock.calls[0][0].action).toBe('update')
  })
  it('409 and a failure row on a secret ProxCenter did not write', async () => {
    applyMock.mockResolvedValueOnce({ ok: false, errorCode: 'conflict' })
    const res = await post(body)
    expect(res.status).toBe(409)
    expect(auditMock.mock.calls[0][0]).toMatchObject({ status: 'failure', details: { error: 'conflict' } })
  })
  it('refuses before touching the cluster: gate, body, cluster, registry, credentials', async () => {
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await post(body)).status).toBe(403)
    expect((await post({ ...body, namespace: 'Bad' })).status).toBe(400)
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await post(body)).status).toBe(404)
    findRegistryMock.mockResolvedValueOnce(null)
    expect((await post(body)).status).toBe(404)
    findRegistryMock.mockResolvedValueOnce({ id: 'g1', name: 'hub', registryHost: 'docker.io', username: null, secretEnc: null })
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'no_credentials' })
    expect(applyMock).not.toHaveBeenCalled()
    expect(findRegistryMock).toHaveBeenCalledWith('t1', 'g1')
  })
  it('stops at the tenant', async () => {
    tenantMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 401 }) })
    expect((await post(body)).status).toBe(401)
  })
})

const del = async (query: string) => callRoute((await import('./route')).DELETE, { params, url: `http://localhost/api/v1/k8s/clusters/c1/pull-secrets${query}` })

describe('DELETE pull-secrets', () => {
  it('removes the secret ProxCenter wrote, says which service accounts lost it, and audits it', async () => {
    const res = await del('?namespace=shop&name=harbor-pull')
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ serviceAccounts: ['default'] })
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(deleteMock).toHaveBeenCalledWith({ clusterId: 'c1', credentialVersion: 3 }, 'shop', 'harbor-pull')
    expect(auditMock.mock.calls[0][0]).toMatchObject({
      action: 'delete', resourceType: 'kubernetesPullSecret', resourceId: 'c1/shop/harbor-pull', status: 'success',
      details: { cluster: 'prod', namespace: 'shop', serviceAccounts: ['default'] },
    })
  })

  it('409 and a failure row on a secret ProxCenter did not write', async () => {
    deleteMock.mockResolvedValue({ ok: false, errorCode: 'conflict' })
    const res = await del('?namespace=shop&name=harbor-pull')
    expect(res.status).toBe(409)
    expect(auditMock.mock.calls[0][0]).toMatchObject({ action: 'delete', status: 'failure', details: { error: 'conflict' } })
  })

  it('refuses before touching the cluster: gate, target, cluster', async () => {
    permMock.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await del('?namespace=shop&name=harbor-pull')).status).toBe(403)
    expect((await del('?namespace=Shop&name=harbor-pull')).status).toBe(400)
    expect((await del('?namespace=shop')).status).toBe(400)
    getWithCredMock.mockResolvedValueOnce(null)
    expect((await del('?namespace=shop&name=harbor-pull')).status).toBe(404)
    expect(deleteMock).not.toHaveBeenCalled()
  })
})
