import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ perm: vi.fn(), list: vi.fn(), create: vi.fn(), update: vi.fn(), users: vi.fn(), del: vi.fn(), get: vi.fn(), check: vi.fn(), rewrite: vi.fn() }))
vi.mock('@/lib/k8s/etcd/targetSecrets', () => ({ rewriteTargetSecrets: (...a: unknown[]) => m.rewrite(...a) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sTenantPermission: (...a: unknown[]) => m.perm(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: async () => ({ ok: true, principal: { userId: 'u1' } }) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: async () => null }))
vi.mock('@/lib/backups/s3', async (orig) => ({ ...(await orig<typeof import('@/lib/backups/s3')>()), checkS3Target: (...a: unknown[]) => m.check(...a) }))
vi.mock('@/lib/backups/targets', async (orig) => ({
  ...(await orig<typeof import('@/lib/backups/targets')>()),
  listTargets: (...a: unknown[]) => m.list(...a), createTarget: (...a: unknown[]) => m.create(...a), updateTarget: (...a: unknown[]) => m.update(...a),
  targetUsers: (...a: unknown[]) => m.users(...a), deleteTarget: (...a: unknown[]) => m.del(...a), getTargetWithSecret: (...a: unknown[]) => m.get(...a),
}))

import { GET, POST } from './route'
import { DELETE, PATCH } from './[targetId]/route'
import { POST as TEST } from './test/route'

const body = { name: 'Lab MinIO', endpoint: '10.42.0.150:9000', bucket: 'k8s-backups', folder: 'proxcenter', region: '', insecure: true, accessKey: 'AK', secretKey: 'SK' }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.list.mockResolvedValue([])
  m.users.mockResolvedValue([])
  m.del.mockResolvedValue(true)
  m.rewrite.mockResolvedValue({ updated: [], failed: [] })
})

describe('backup targets', () => {
  it('are for whoever manages Kubernetes in the tenant', async () => {
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await callRoute(GET)).status).toBe(403)
    expect((await callRoute(POST, { method: 'POST', body })).status).toBe(403)
    expect((await callRoute(TEST, { method: 'POST', body })).status).toBe(403)
    expect(m.perm).toHaveBeenCalledWith('k8s.manage')
    expect(m.create).not.toHaveBeenCalled()
    expect(m.check).not.toHaveBeenCalled()
  })

  it('lists them uncached, and creates one with its creator', async () => {
    m.list.mockResolvedValue([{ id: 'b1', name: 'Lab MinIO' }])
    const res = await callRoute(GET)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await readJson(res)).toEqual({ targets: [{ id: 'b1', name: 'Lab MinIO' }] })
    m.create.mockResolvedValue({ id: 'b2', name: 'Lab MinIO' })
    const created = await callRoute(POST, { method: 'POST', body })
    expect(created.status).toBe(201)
    expect(m.create).toHaveBeenCalledWith('t1', expect.objectContaining({ endpoint: '10.42.0.150:9000', secretKey: 'SK', skipTlsVerify: false }), 'u1')
  })

  it('names the field it refuses, and a name already taken', async () => {
    const res = await callRoute(POST, { method: 'POST', body: { ...body, endpoint: 'http://x' } })
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_target', field: 'endpoint' })
    expect((await callRoute(POST, { method: 'POST', body: { ...body, secretKey: '' } })).status).toBe(400)
    m.create.mockRejectedValue({ code: 'P2002' })
    expect((await callRoute(POST, { method: 'POST', body })).status).toBe(409)
  })

  it('keeps the stored key on an edit without one, and never deletes a target a cluster uses', async () => {
    m.get.mockResolvedValue({ id: 'b1', endpoint: body.endpoint, insecure: true, skipTlsVerify: false, secretKey: 'STORED' })
    m.update.mockResolvedValue({ id: 'b1' })
    m.rewrite.mockResolvedValue({ updated: ['helm-recette'], failed: ['lab-k3s'] })
    const edited = await callRoute(PATCH, { method: 'PATCH', params: { targetId: 'b1' }, body: { ...body, secretKey: '' } })
    expect(edited.status).toBe(200)
    expect(m.update.mock.calls[0][2]).toMatchObject({ secretKey: '' })
    // The clusters using it get it at once; those out of reach are named.
    expect(m.rewrite).toHaveBeenCalledWith('t1', 'b1', 'u1')
    expect(await readJson(edited)).toEqual({ target: { id: 'b1' }, clusters: { updated: ['helm-recette'], failed: ['lab-k3s'] } })
    m.update.mockResolvedValue(null)
    m.rewrite.mockClear()
    expect((await callRoute(PATCH, { method: 'PATCH', params: { targetId: 'gone' }, body })).status).toBe(404)
    expect(m.rewrite).not.toHaveBeenCalled()
    m.users.mockResolvedValue(['helm-recette'])
    const res = await callRoute(DELETE, { method: 'DELETE', params: { targetId: 'b1' } })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'in_use', clusters: ['helm-recette'] })
    expect(m.del).not.toHaveBeenCalled()
  })

  it('keeps the stored key on an edit only when the endpoint and its TLS stay: another host would get the key', async () => {
    m.get.mockResolvedValue({ id: 'b1', endpoint: body.endpoint, insecure: true, skipTlsVerify: false, secretKey: 'STORED' })
    const moved = await callRoute(PATCH, { method: 'PATCH', params: { targetId: 'b1' }, body: { ...body, endpoint: 'evil.example.net:9000', secretKey: '' } })
    expect(moved.status).toBe(400)
    expect(await readJson(moved)).toEqual({ error: 'invalid_target', field: 'secretKey' })
    expect(m.update).not.toHaveBeenCalled()
  })

  it('checks a target with the key typed, or the stored one of the target being edited', async () => {
    m.check.mockResolvedValue({ ok: true })
    expect(await readJson(await callRoute(TEST, { method: 'POST', body }))).toEqual({ ok: true })
    expect(m.check.mock.calls[0][0]).toMatchObject({ endpoint: '10.42.0.150:9000', secretKey: 'SK' })
    m.get.mockResolvedValue({ id: 'b1', endpoint: body.endpoint, insecure: !!body.insecure, skipTlsVerify: !!body.skipTlsVerify, secretKey: 'STORED' })
    m.check.mockResolvedValue({ ok: false, code: 'auth_failed', status: 403 })
    expect(await readJson(await callRoute(TEST, { method: 'POST', body: { ...body, id: 'b1', secretKey: '' } }))).toEqual({ ok: false, code: 'auth_failed' })
    expect(m.get).toHaveBeenCalledWith('t1', 'b1')
    expect(m.check.mock.calls[1][0].secretKey).toBe('STORED')
  })
})
