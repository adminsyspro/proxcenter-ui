import { beforeEach, describe, expect, it, vi } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ perm: vi.fn(), tenant: vi.fn(), provider: vi.fn(), stored: vi.fn(), check: vi.fn(), infra: vi.fn() }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: unknown) => h }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sTenantPermission: (...a: unknown[]) => m.perm(...a) }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: () => m.tenant() }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: () => m.provider() }))
vi.mock('@/lib/backups/targets', async (orig) => ({ ...(await orig<typeof import('@/lib/backups/targets')>()), getTargetWithSecret: (...a: unknown[]) => m.stored(...a) }))
vi.mock('@/lib/backups/s3', async (orig) => ({ ...(await orig<typeof import('@/lib/backups/s3')>()), checkS3Target: (...a: unknown[]) => m.check(...a) }))
vi.mock('@/lib/k8s/server/providerInfra', async (orig) => ({ ...(await orig<typeof import('@/lib/k8s/server/providerInfra')>()), providerInfraBlock: () => m.infra() }))

import { POST } from './route'

const target = (over: Record<string, unknown> = {}) => ({ name: 'pt', endpoint: 's3.example.com', bucket: 'backups', region: 'us-east-1', folder: '', insecure: false, skipTlsVerify: false, accessKey: 'AK', secretKey: 'SK', ...over })
const tenantBlock = () => false

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 'acme' })
  m.provider.mockResolvedValue(new Response(null, { status: 403 }))
  m.infra.mockResolvedValue(tenantBlock)
  m.check.mockResolvedValue({ ok: false, code: 'not_found', status: 404 })
})

describe('POST backup-targets/test', () => {
  it('a tenant never reaches a single-label service name (orchestrator, postgres), nothing dialed', async () => {
    const res = await callRoute(POST, { body: target({ endpoint: 'orchestrator:8080', insecure: true }) })
    expect(await readJson(res)).toEqual({ ok: false, code: 'blocked' })
    expect(m.check).not.toHaveBeenCalled()
  })

  it('a tenant checks with the provider\'s infrastructure refused, and reads no upstream status', async () => {
    const res = await callRoute(POST, { body: target() })
    expect(m.check).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 's3.example.com' }), expect.any(Date), { blockAlso: tenantBlock })
    expect(await readJson(res)).toEqual({ ok: false, code: 'not_found' })
  })

  it('the provider checks without the extra block', async () => {
    m.provider.mockResolvedValue(null)
    await callRoute(POST, { body: target({ endpoint: 'minio:9000', insecure: true }) })
    expect(m.check).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'minio:9000' }), expect.any(Date), {})
  })

  it('reuses a stored key only for the endpoint and TLS settings it was saved with', async () => {
    m.stored.mockResolvedValue({ id: 't1', endpoint: 's3.example.com', insecure: false, skipTlsVerify: false, secretKey: 'STORED' })
    await callRoute(POST, { body: target({ id: 't1', secretKey: '' }) })
    expect(m.check).toHaveBeenLastCalledWith(expect.objectContaining({ secretKey: 'STORED' }), expect.any(Date), expect.anything())
    m.check.mockClear()
    for (const over of [{ endpoint: 'evil.example.net' }, { insecure: true }, { skipTlsVerify: true }]) {
      const res = await callRoute(POST, { body: target({ id: 't1', secretKey: '', ...over }) })
      expect(res.status, JSON.stringify(over)).toBe(400)
      expect(await readJson(res)).toEqual({ error: 'invalid_target', field: 'secretKey' })
    }
    expect(m.check).not.toHaveBeenCalled()
  })
})
