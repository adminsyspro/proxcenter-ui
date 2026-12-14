import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({
  perm: vi.fn(), tenant: vi.fn(), cluster: vi.fn(), list: vi.fn(), config: vi.fn(),
  inspect: vi.fn(), install: vi.fn(), upgrade: vi.fn(), setSource: vi.fn(), audit: vi.fn(),
  scope: vi.fn(), principal: vi.fn(), actAs: vi.fn(),
}))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => m.perm(...a), requireK8sClusterPermission: (p: unknown) => m.perm(p), requireK8sTenantPermission: (...a: any[]) => m.perm(...a), requireK8sSharedPermission: (...a: any[]) => m.perm(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => m.tenant(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/helm', () => ({ listHelmReleases: (...a: any[]) => m.list(...a), getHelmReleaseCurrent: (...a: any[]) => m.config(...a) }))
vi.mock('@/lib/k8s/helm/catalog', () => ({ inspectChart: (...a: any[]) => m.inspect(...a) }))
vi.mock('@/lib/k8s/helm/actions', () => ({ startReleaseInstall: (...a: any[]) => m.install(...a), startReleaseUpgrade: (...a: any[]) => m.upgrade(...a) }))
vi.mock('@/lib/k8s/helm/sourceRepo', () => ({ setReleaseSource: (...a: any[]) => m.setSource(...a) }))
vi.mock('@/lib/k8s/infra/actor', () => ({ actorName: async () => 'admin@lab' }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))
vi.mock('@/lib/k8s/namespaceScope', () => ({
  requireK8sNamespaceScope: (...a: any[]) => m.scope(...a),
  namespaceInScope: (s: any, ns: string) => s.all || s.namespaces.has(ns),
}))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => m.principal() }))
vi.mock('@/lib/k8s/relay/actAs', async (orig) => ({
  ...(await orig<typeof import('@/lib/k8s/relay/actAs')>()),
  actAsUser: (...a: any[]) => m.actAs(...a),
}))

import { POST } from './route'

const cred = { apiServerUrl: 'https://k:6443', credential: 'tok' }
const source = { type: 'artifacthub', repo: 'bitnami', chart: 'redis' }
const DEFAULTS = 'replicaCount: 1\nservice:\n  type: ClusterIP\n  port: 80\nauth:\n  password: ""\n'
const EDITED = 'replicaCount: 1\nservice:\n  type: LoadBalancer\n  port: 80\nauth:\n  password: ""\n'
const DIGEST = 'sha256:abc'
const OP = { id: 'op1', kind: 'install', clusterId: 'c1', namespace: 'cache', release: 'redis', chart: 'redis', version: '20.1.0', status: 'running', startedAt: 'now' }
const body = (extra: Record<string, unknown> = {}) => ({ source, version: '20.1.0', digest: DIGEST, namespace: 'cache', release: 'redis', values: EDITED, ...extra })
const call = (b: unknown) => callRoute(POST, { params: { id: 'c1' }, body: b as any })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.cluster.mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: cred })
  m.inspect.mockResolvedValue({ ok: true, value: { name: 'redis', version: '20.1.0', values: DEFAULTS, schema: '', digest: DIGEST } })
  m.install.mockResolvedValue({ ok: true, value: OP })
  m.setSource.mockResolvedValue(undefined)
  m.audit.mockResolvedValue('a1')
  // The namespace guard says what the cluster check says, unless a test makes a project member.
  m.scope.mockImplementation(async (p: unknown) => {
    const denied = await m.perm(p)
    return denied ? { response: denied } : { scope: { all: true } }
  })
  m.principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', userEmail: 'ann@example.com', tenantId: 't1' } })
})

describe('POST helm releases (install) by a project member', () => {
  const AS = { user: 'proxcenter:user:ann@example.com', groups: ['proxcenter:ns:cache:admin'] }
  beforeEach(() => {
    m.scope.mockResolvedValue({ scope: { all: false, namespaces: new Set(['cache']), projects: [{ id: 'p1', name: 'team' }] } })
    m.actAs.mockResolvedValue({ ok: true, as: AS, grants: { cluster: null, namespaces: { cache: 'admin' } } })
  })

  it('installs in its namespace acting as itself, audited with who it acted as', async () => {
    const res = await call(body())
    expect(res.status).toBe(202)
    expect(m.scope).toHaveBeenCalledWith('k8s.manage', 'c1')
    expect(m.install).toHaveBeenCalledWith('c1', cred, expect.objectContaining({ namespace: 'cache', release: 'redis' }), AS)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', details: expect.objectContaining({ actingAs: AS.user }) }))
  })

  it('never installs outside its projects\' namespaces, nor where its role reads only', async () => {
    expect((await call(body({ namespace: 'kube-system' }))).status).toBe(403)
    m.actAs.mockResolvedValue({ ok: true, as: AS, grants: { cluster: null, namespaces: { cache: 'view' } } })
    const res = await call(body())
    expect(res.status).toBe(403)
    expect(await readJson(res)).toEqual({ error: 'member_read_only' })
    expect(m.install).not.toHaveBeenCalled()
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }))
  })
})

describe('POST helm releases (install)', () => {
  it('k8s.view only: 403, nothing inspected nor started', async () => {
    m.perm.mockImplementation(async (p: string) => (p === 'k8s.manage' ? new Response('no', { status: 403 }) : null))
    expect((await call(body())).status).toBe(403)
    expect(m.perm).toHaveBeenCalledWith('k8s.manage')
    expect(m.inspect).not.toHaveBeenCalled()
    expect(m.install).not.toHaveBeenCalled()
  })

  it('a brick namespace or release: 409 managed_by_infra, nothing inspected nor started', async () => {
    for (const b of [body({ namespace: 'metallb-system' }), body({ namespace: 'csi-proxmox', release: 'proxmox-csi-plugin' })]) {
      const res = await call(b)
      expect(res.status).toBe(409)
      expect(await readJson(res)).toEqual({ error: 'managed_by_infra' })
    }
    expect(m.inspect).not.toHaveBeenCalled()
    expect(m.install).not.toHaveBeenCalled()
  })

  it('a digest that differs from the inspection: 409 digest_mismatch', async () => {
    const res = await call(body({ digest: 'sha256:other' }))
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'digest_mismatch' })
    expect(m.inspect).toHaveBeenCalledWith(source, '20.1.0', expect.any(AbortSignal))
    expect(m.install).not.toHaveBeenCalled()
  })

  it('sends only what differs from the defaults, as JSON', async () => {
    const res = await call(body())
    expect(res.status).toBe(202)
    expect(await readJson(res)).toEqual(OP)
    expect(m.install).toHaveBeenCalledWith('c1', cred, { source, version: '20.1.0', digest: DIGEST, namespace: 'cache', release: 'redis', values: '{"service":{"type":"LoadBalancer"}}' }, undefined)
  })

  it('values left at the defaults: "{}"', async () => {
    await call(body({ values: DEFAULTS }))
    expect(m.install.mock.calls[0][2].values).toBe('{}')
  })

  it('invalid YAML: 400 invalid_values', async () => {
    const res = await call(body({ values: 'a: [1\n' }))
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'invalid_values' })
    expect(m.install).not.toHaveBeenCalled()
  })

  it('a mask in an install (no release to restore from): 400 mask_misplaced, quoted or not', async () => {
    for (const v of ['auth:\n  password: "[redacted:0123abcd]"\n', 'auth:\n  password: [redacted:0123abcd]\n']) {
      const res = await call(body({ values: v }))
      expect(res.status).toBe(400)
      expect(await readJson(res)).toMatchObject({ error: 'mask_misplaced', path: expect.stringContaining('auth.password') })
    }
    expect(m.install).not.toHaveBeenCalled()
  })

  it('202: the chart source is recorded for the release', async () => {
    await call(body())
    expect(m.setSource).toHaveBeenCalledWith('t1', 'c1', 'cache', 'redis', source, 'admin@lab')
  })

  it('a source that cannot be recorded does not turn the started operation into an error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.setSource.mockRejectedValueOnce(new Error('release source belongs to another tenant'))
    const res = await call(body({ values: `${EDITED}token: s3cret\n` }))
    expect(res.status).toBe(202)
    expect(JSON.stringify(log.mock.calls)).not.toContain('s3cret')
    log.mockRestore()
  })

  it('refused by the orchestrator (release_busy): relayed, no source written', async () => {
    m.install.mockResolvedValueOnce({ ok: false, status: 409, code: 'release_busy', error: 'busy' })
    const res = await call(body())
    expect(res.status).toBe(409)
    expect(await readJson(res)).toMatchObject({ error: 'release_busy' })
    expect(m.setSource).not.toHaveBeenCalled()
    expect(m.audit.mock.calls.at(-1)![0]).toMatchObject({ status: 'failure', details: { error: 'release_busy' } })
  })

  it('the audit carries chart, version, namespace, release and operation, never the values', async () => {
    const values = `${EDITED.replace('password: ""', 'password: s3cret')}extra: s3cret\n`
    await call(body({ values }))
    expect(m.audit).toHaveBeenCalledTimes(1)
    const row = m.audit.mock.calls[0][0]
    expect(row).toMatchObject({
      action: 'create', category: 'k8s', resourceType: 'kubernetesHelmRelease', resourceId: 'c1/cache/redis', resourceName: 'redis', status: 'success',
      details: { cluster: 'prod', namespace: 'cache', release: 'redis', operation: 'install', chart: 'bitnami/redis', version: '20.1.0', operationId: 'op1' },
    })
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('s3cret')
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('LoadBalancer')
  })

  it('every refusal is audited by the route itself, without the values', async () => {
    for (const b of [body({ values: 'a: [1\npassword: s3cret' }), body({ digest: 'x' }), body({ namespace: 'Bad' }), { ...body(), source: { type: 'oci' } }]) await call(b)
    expect(m.audit).toHaveBeenCalledTimes(4)
    for (const [row] of m.audit.mock.calls) expect(row.status).toBe('failure')
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('s3cret')
  })

  it('refuses a bad body before the catalog', async () => {
    const bad = [null, {}, body({ version: 'a b' }), body({ digest: 7 }), body({ values: 7 }), body({ release: '-x' }), body({ namespace: 'a_b' }), { ...body(), source: { ...source, repo: '../x' } }]
    for (const b of bad) expect((await call(b)).status).toBe(400)
    expect(m.inspect).not.toHaveBeenCalled()
  })

  it('a body over 2 MB: 413', async () => {
    const res = await call(body({ values: `a: "${'x'.repeat(2 * 1024 * 1024)}"\n` }))
    expect(res.status).toBe(413)
    expect(m.inspect).not.toHaveBeenCalled()
  })

  it('a catalog failure keeps its status and code', async () => {
    m.inspect.mockResolvedValueOnce({ ok: false, status: 502, code: 'catalog_unreachable' })
    const res = await call(body())
    expect(res.status).toBe(502)
    expect(await readJson(res)).toEqual({ error: 'catalog_unreachable' })
  })
})
