import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const permMock = vi.fn()
const tenantMock = vi.fn()
const listMock = vi.fn()
const createMock = vi.fn()
const recordMock = vi.fn()
const checkMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => permMock(...a), requireK8sClusterPermission: (p: unknown) => permMock(p), requireK8sTenantPermission: (...a: any[]) => permMock(...a), requireK8sSharedPermission: (...a: any[]) => permMock(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => tenantMock(...a) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: async () => ({ ok: true, principal: { kind: 'session', userId: 'u1' } }) }))
vi.mock('@/lib/k8s/registries/repository', () => ({
  listRegistries: (...a: any[]) => listMock(...a),
  createRegistry: (...a: any[]) => createMock(...a),
  recordCheck: (...a: any[]) => recordMock(...a),
  isUniqueViolation: (e: any) => e?.code === 'P2002',
}))
vi.mock('@/lib/k8s/registries/check', () => ({ checkRegistry: (...a: any[]) => checkMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

beforeEach(() => {
  permMock.mockReset().mockResolvedValue(null)
  tenantMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1' })
  listMock.mockReset().mockResolvedValue([{ id: 'g1', name: 'harbor' }])
  createMock.mockReset().mockResolvedValue({ id: 'g2' })
  recordMock.mockReset().mockResolvedValue({ id: 'g2', name: 'hub', lastCheckOk: false, lastCheckError: 'unreachable' })
  checkMock.mockReset().mockResolvedValue({ ok: false, error: 'unreachable' })
})

const route = () => import('./route')

describe('GET registries', () => {
  it('lists the tenant registries under k8s.view', async () => {
    const res = await callRoute((await route()).GET, {})
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ registries: [{ id: 'g1', name: 'harbor' }] })
    expect(permMock).toHaveBeenCalledWith('k8s.view')
    expect(listMock).toHaveBeenCalledWith('t1')
  })
  it('stops at the permission gate and at the tenant', async () => {
    permMock.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute((await route()).GET, {})).status).toBe(403)
    tenantMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 401 }) })
    expect((await callRoute((await route()).GET, {})).status).toBe(401)
    expect(listMock).not.toHaveBeenCalled()
  })
})

describe('POST registries', () => {
  const body = { name: 'hub', kind: 'dockerhub', namespace: 'acme', username: 'me', secret: 'pat' }
  it('saves under k8s.manage, then checks and keeps the check, even a failed one', async () => {
    const res = await callRoute((await route()).POST, { body })
    expect(res.status).toBe(201)
    expect(await readJson(res)).toEqual({ registry: { id: 'g2', name: 'hub', lastCheckOk: false, lastCheckError: 'unreachable' } })
    expect(permMock).toHaveBeenCalledWith('k8s.manage')
    expect(createMock.mock.calls[0][1]).toMatchObject({ name: 'hub', kind: 'dockerhub', registryHost: 'docker.io', secret: 'pat' })
    expect(createMock.mock.calls[0][2]).toBe('u1')
    expect(checkMock.mock.calls[0][0]).toMatchObject({ kind: 'dockerhub', namespace: 'acme', username: 'me', secret: 'pat' })
    expect(recordMock).toHaveBeenCalledWith('t1', 'g2', false, 'unreachable')
  })
  it('400 with the field in error, 409 on a name taken', async () => {
    const bad = await callRoute((await route()).POST, { body: { ...body, kind: 'quay' } })
    expect(bad.status).toBe(400)
    expect(await readJson(bad)).toEqual({ error: 'invalid_kind' })
    createMock.mockRejectedValueOnce({ code: 'P2002' })
    const taken = await callRoute((await route()).POST, { body })
    expect(taken.status).toBe(409)
    expect(checkMock).not.toHaveBeenCalled()
  })
})
