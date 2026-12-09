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
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => getWithCredMock(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/manifest', () => ({ readManifest: (...a: any[]) => readMock(...a), applyManifest: (...a: any[]) => applyMock(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => auditMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

const params = { id: 'c1' }
const get = async (q: Record<string, string>) => callRoute((await import('./route')).GET, { params, searchParams: q })
const post = async (b: Record<string, unknown>) => callRoute((await import('./route')).POST, { params, body: b })

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  getWithCredMock.mockReset().mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 3 }, credential: {} })
  readMock.mockReset().mockResolvedValue({ ok: true, value: { yaml: 'kind: Deployment\n' } })
  applyMock.mockReset().mockResolvedValue({ ok: true, value: { results: [{ apiVersion: 'apps/v1', kind: 'Deployment', namespace: 'shop', name: 'web', action: 'update' }] } })
  auditMock.mockReset().mockResolvedValue('a1')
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
  })

  it('says why YAML is refused, and refuses a body that is not a request', async () => {
    applyMock.mockResolvedValue({ ok: false, errorCode: 'invalid_yaml', message: 'bad indentation' })
    const res = await post({ yaml: 'x', mode: 'import' })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_yaml', message: 'bad indentation' })
    expect((await post({ yaml: 'x', mode: 'nope' })).status).toBe(400)
  })
})
