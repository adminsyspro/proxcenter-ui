import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const accessMock = vi.fn()
const recordMock = vi.fn()
const checkMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/registries/routeAccess', () => ({ requireRegistry: (...a: any[]) => accessMock(...a) }))
vi.mock('@/lib/k8s/registries/repository', () => ({ recordCheck: (...a: any[]) => recordMock(...a), connOf: (r: any) => ({ kind: r.kind }) }))
vi.mock('@/lib/k8s/registries/check', () => ({ checkRegistry: (...a: any[]) => checkMock(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

beforeEach(() => {
  accessMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', row: { id: 'g1', kind: 'generic' } })
  recordMock.mockReset().mockResolvedValue({ id: 'g1', lastCheckOk: false, lastCheckError: 'tls' })
  checkMock.mockReset().mockResolvedValue({ ok: false, error: 'tls' })
})

describe('POST check', () => {
  it('records the result of a new check', async () => {
    const res = await callRoute((await import('./route')).POST, { params: { id: 'g1' } })
    expect(res.status).toBe(200)
    expect(accessMock).toHaveBeenCalledWith('g1', 'k8s.manage')
    expect(recordMock).toHaveBeenCalledWith('t1', 'g1', false, 'tls')
    expect(await readJson(res)).toEqual({ registry: { id: 'g1', lastCheckOk: false, lastCheckError: 'tls' } })
  })
  it('stops when the registry is not reachable for the caller', async () => {
    accessMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 404 }) })
    expect((await callRoute((await import('./route')).POST, { params: { id: 'g1' } })).status).toBe(404)
    expect(checkMock).not.toHaveBeenCalled()
  })
})
