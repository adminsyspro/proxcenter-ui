import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute } from '@/__tests__/setup/route-test'

// The real withAudit wrapper: its safety-net row would keep the request body
// (the values). The route must audit every outcome itself so it never writes.
const m = vi.hoisted(() => ({ perm: vi.fn(), cluster: vi.fn(), inspect: vi.fn(), install: vi.fn(), rows: [] as any[] }))

vi.mock('@/lib/audit', async () => {
  const { markAuditExplicit } = await import('@/lib/audit/scope')
  return { audit: async (row: any) => { markAuditExplicit(); m.rows.push(row) } }
})
vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => m.perm(...a), requireK8sClusterPermission: (p: unknown) => m.perm(p), requireK8sTenantPermission: (...a: any[]) => m.perm(...a), requireK8sSharedPermission: (...a: any[]) => m.perm(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: async () => ({ ok: true, tenantId: 't1' }) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/helm', () => ({ listHelmReleases: vi.fn(), getHelmReleaseCurrent: vi.fn() }))
vi.mock('@/lib/k8s/helm/catalog', () => ({ inspectChart: (...a: any[]) => m.inspect(...a) }))
vi.mock('@/lib/k8s/helm/actions', () => ({ startReleaseInstall: (...a: any[]) => m.install(...a), startReleaseUpgrade: vi.fn() }))
vi.mock('@/lib/k8s/helm/sourceRepo', () => ({ setReleaseSource: async () => undefined, getReleaseSource: async () => null }))
vi.mock('@/lib/k8s/infra/actor', () => ({ actorName: async () => 'admin@lab' }))

import { POST } from '@/app/api/v1/k8s/clusters/[id]/helm/releases/route'
import { withAudit } from '@/lib/audit/withAudit'
import { findLeftMask, isBrickNamespace, MAX_VALUES_BYTES } from './releaseWrite'

const source = { type: 'artifacthub', repo: 'bitnami', chart: 'redis' }
const body = (extra: Record<string, unknown> = {}) => ({ source, version: '1.0.0', digest: 'sha256:a', namespace: 'cache', release: 'redis', values: 'password: s3cret-value\n', ...extra })
/** A real content-length: without one withAudit captures no body, and "no body in the audit" would prove nothing. */
const sized = (b: unknown) => ({ params: { id: 'c1' }, body: b as any, headers: { 'content-length': String(Buffer.byteLength(JSON.stringify(b))) } })

beforeEach(() => {
  m.rows.length = 0
  m.perm.mockReset().mockResolvedValue(null)
  m.cluster.mockReset().mockResolvedValue({ row: { name: 'prod', credentialVersion: 1 }, credential: {} })
  m.inspect.mockReset().mockResolvedValue({ ok: true, value: { values: '', digest: 'sha256:a' } })
  m.install.mockReset().mockResolvedValue({ ok: true, value: { id: 'op1' } })
})

describe('install through the real withAudit', () => {
  it('the safety net does capture such a body (the check below is not empty), its values document masked', async () => {
    const bare = withAudit({ category: 'k8s', resourceType: 'kubernetesHelmRelease' }, async () => new Response(null, { status: 400 }))
    await callRoute(bare as any, sized(body()))
    expect(m.rows).toHaveLength(1)
    expect(m.rows[0].details.request).toMatchObject({ release: 'redis', namespace: 'cache', values: '[redacted]' })
    expect(JSON.stringify(m.rows[0].details.request)).not.toContain('s3cret-value')
  })

  it('one row per outcome, the route\'s own, never the body', async () => {
    const outcomes = [
      body(),
      body({ values: 'a: [\n' }),
      body({ namespace: 'metallb-system' }),
      body({ digest: 'sha256:b' }),
      { ...body(), source: null },
    ]
    m.inspect.mockImplementation(async () => ({ ok: true, value: { values: '', digest: 'sha256:a' } }))
    m.perm.mockResolvedValueOnce(new Response('no', { status: 403 }))
    expect((await callRoute(POST, sized(body()))).status).toBe(403)
    for (const b of outcomes) await callRoute(POST, sized(b))
    expect(m.rows).toHaveLength(outcomes.length + 1)
    for (const row of m.rows) {
      expect(row.details.request).toBeUndefined()
      expect(row.details.operation).toBe('install')
    }
    expect(JSON.stringify(m.rows)).not.toContain('s3cret')
  })

  it('a thrown step is a 500 audited by the route, nothing of the error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.inspect.mockRejectedValueOnce(new Error('boom s3cret-value'))
    const res = await callRoute(POST, { params: { id: 'c1' }, body: body() })
    expect(res.status).toBe(500)
    expect(m.rows).toHaveLength(1)
    expect(m.rows[0]).toMatchObject({ status: 'failure', details: { error: 'internal_error' } })
    expect(JSON.stringify([m.rows, log.mock.calls, await res.text()])).not.toContain('s3cret')
    log.mockRestore()
  })

  it('no row behind a 401 (no actor), as withAudit does', async () => {
    m.perm.mockResolvedValueOnce(new Response('no', { status: 401 }))
    expect((await callRoute(POST, { params: { id: 'c1' }, body: body() })).status).toBe(401)
    expect(m.rows).toHaveLength(0)
  })
})

describe('a dropped request', () => {
  it('aborts the inspection it was waiting on, and starts nothing', async () => {
    let seen: AbortSignal | undefined
    m.inspect.mockImplementationOnce((_s: unknown, _v: unknown, signal: AbortSignal) => {
      seen = signal
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, status: 502, code: 'orchestrator_unavailable' })))
    })
    const browser = new AbortController()
    const req = new Request('http://test.local/_', { method: 'POST', body: JSON.stringify(body()), headers: { 'content-type': 'application/json' }, signal: browser.signal })
    const pending = POST(req, { params: Promise.resolve({ id: 'c1' }) })
    await vi.waitFor(() => expect(seen).toBeDefined())
    expect(seen?.aborted).toBe(false)
    browser.abort()
    expect(seen?.aborted).toBe(true)
    expect((await pending).status).toBe(502)
    expect(m.install).not.toHaveBeenCalled()
  })
})

describe('values over the orchestrator limit', () => {
  it('a delta over 1 MiB: 400 invalid_values before any start', async () => {
    const big = 'a'.repeat(MAX_VALUES_BYTES)
    const res = await callRoute(POST, { params: { id: 'c1' }, body: body({ values: `blob: "${big}"\n` }) })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_values' })
    expect(m.install).not.toHaveBeenCalled()
    expect(m.rows[0]).toMatchObject({ status: 'failure', details: { error: 'invalid_values' } })
  })
  it('a delta of exactly the limit is sent', async () => {
    const res = await callRoute(POST, { params: { id: 'c1' }, body: body({ values: `b: "${'a'.repeat(MAX_VALUES_BYTES - 8)}"\n` }) })
    expect(res.status).toBe(202)
    expect(Buffer.byteLength(m.install.mock.calls[0][2].values)).toBe(MAX_VALUES_BYTES)
  })
})

describe('findLeftMask and isBrickNamespace', () => {
  it('finds a mask in a string, a list or a key, with its path', () => {
    expect(findLeftMask({ a: { b: 'x' }, c: [1, true, null] })).toBeNull()
    expect(findLeftMask({ a: { b: 'pre [redacted:0123abcd] post' } })).toBe('a.b')
    expect(findLeftMask({ a: ['ok', 'redacted:0123ABCD'] })).toBe('a[1]')
    expect(findLeftMask({ 'k.e': { '[redacted:0123abcd]': 1 } })).toBe('["k.e"]["[redacted:0123abcd]"]')
  })
  it('the brick namespaces', () => {
    expect(isBrickNamespace('metallb-system')).toBe(true)
    expect(isBrickNamespace('csi-proxmox')).toBe(true)
    expect(isBrickNamespace('metallb')).toBe(false)
  })
})
