import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { RegistryError } from '@/lib/k8s/registries/http'

const accessMock = vi.fn()
const reposMock = vi.fn()
const tagsMock = vi.fn()

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view' } }))
vi.mock('@/lib/k8s/registries/routeAccess', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/k8s/registries/routeAccess')>()),
  requireRegistry: (...a: any[]) => accessMock(...a),
}))
vi.mock('@/lib/k8s/registries/repository', () => ({ connOf: (r: any) => r }))
vi.mock('@/lib/k8s/registries/adapters', () => ({ adapterFor: () => ({ repositories: reposMock, tags: tagsMock }) }))

beforeEach(() => {
  accessMock.mockReset().mockResolvedValue({ ok: true, tenantId: 't1', row: { id: 'g1' } })
  reposMock.mockReset().mockResolvedValue({ items: [{ name: 'a', ref: 'a' }], truncated: false })
  tagsMock.mockReset().mockResolvedValue({ items: [{ name: 'v1' }], truncated: false })
})

describe('GET repositories', () => {
  it('serves the listing under k8s.view', async () => {
    const res = await callRoute((await import('./route')).GET, { params: { id: 'g1' } })
    expect(res.status).toBe(200)
    expect(accessMock).toHaveBeenCalledWith('g1', 'k8s.view')
    expect(await readJson(res)).toEqual({ items: [{ name: 'a', ref: 'a' }], truncated: false })
  })
  it('502 with the code when the registry fails, 400 on a bad reference', async () => {
    reposMock.mockRejectedValueOnce(new RegistryError('auth_failed', 'x', 401))
    const res = await callRoute((await import('./route')).GET, { params: { id: 'g1' } })
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'auth_failed', upstreamStatus: 401 })
    reposMock.mockRejectedValueOnce(new RegistryError('invalid_url', 'x'))
    expect((await callRoute((await import('./route')).GET, { params: { id: 'g1' } })).status).toBe(400)
  })
  it('lets any other failure through', async () => {
    reposMock.mockRejectedValueOnce(new Error('boom'))
    await expect(callRoute((await import('./route')).GET, { params: { id: 'g1' } })).rejects.toThrow('boom')
  })
})

describe('GET tags', () => {
  it('needs a ref and passes it to the adapter', async () => {
    const tags = (await import('../tags/route')).GET
    expect((await callRoute(tags, { params: { id: 'g1' }, url: 'http://localhost/api/v1/k8s/registries/g1/tags' })).status).toBe(400)
    const res = await callRoute(tags, { params: { id: 'g1' }, url: 'http://localhost/api/v1/k8s/registries/g1/tags?ref=3%3A7' })
    expect(res.status).toBe(200)
    expect(tagsMock).toHaveBeenCalledWith('3:7')
    tagsMock.mockRejectedValueOnce(new RegistryError('timeout', 'x'))
    expect((await callRoute(tags, { params: { id: 'g1' }, url: 'http://localhost/api/v1/k8s/registries/g1/tags?ref=a' })).status).toBe(502)
  })
  it('stops at the access check', async () => {
    accessMock.mockResolvedValueOnce({ ok: false, response: new Response('x', { status: 403 }) })
    expect((await callRoute((await import('../tags/route')).GET, { params: { id: 'g1' }, url: 'http://localhost/x?ref=a' })).status).toBe(403)
  })
})
