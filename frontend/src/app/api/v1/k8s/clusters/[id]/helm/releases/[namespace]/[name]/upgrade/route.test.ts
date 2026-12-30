import { describe, it, expect, vi, beforeEach } from 'vitest'
import { callRoute, readJson } from '@/__tests__/setup/route-test'
import { maskValue } from '@/lib/k8s/helm/redact'

const m = vi.hoisted(() => ({
  perm: vi.fn(), tenant: vi.fn(), cluster: vi.fn(), config: vi.fn(),
  inspect: vi.fn(), install: vi.fn(), upgrade: vi.fn(), setSource: vi.fn(), getSource: vi.fn(), audit: vi.fn(),
}))

vi.mock('@/lib/api-tokens/routeGuard', () => ({ withPublicApiGuard: (_id: string, handler: any) => handler }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sPermission: (...a: any[]) => m.perm(...a), requireK8sClusterPermission: (p: unknown) => m.perm(p), requireK8sTenantPermission: (...a: any[]) => m.perm(...a), requireK8sSharedPermission: (...a: any[]) => m.perm(...a), k8sClusterPerimeter: async () => ({ all: true }), inPerimeter: () => true }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { K8S_VIEW: 'k8s.view', K8S_MANAGE: 'k8s.manage' } }))
vi.mock('@/lib/k8s/strictTenant', () => ({ resolveStrictTenant: (...a: any[]) => m.tenant(...a) }))
vi.mock('@/lib/k8s/repository', () => ({ getClusterWithCredential: (...a: any[]) => m.cluster(...a) }))
vi.mock('@/lib/k8s/orchestrator', () => ({ credToInput: (a: any) => ({ clusterId: a.clusterId }) }))
vi.mock('@/lib/k8s/server/helm', () => ({ getHelmReleaseCurrent: (...a: any[]) => m.config(...a) }))
vi.mock('@/lib/k8s/helm/catalog', () => ({ inspectChart: (...a: any[]) => m.inspect(...a) }))
vi.mock('@/lib/k8s/helm/actions', () => ({ startReleaseInstall: (...a: any[]) => m.install(...a), startReleaseUpgrade: (...a: any[]) => m.upgrade(...a) }))
vi.mock('@/lib/k8s/helm/sourceRepo', () => ({ setReleaseSource: (...a: any[]) => m.setSource(...a), getReleaseSource: (...a: any[]) => m.getSource(...a) }))
vi.mock('@/lib/k8s/infra/actor', () => ({ actorName: async () => 'admin@lab' }))
vi.mock('@/lib/audit', () => ({ audit: (...a: any[]) => m.audit(...a) }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_s: unknown, h: any) => h }))

import { POST } from './route'

const cred = { apiServerUrl: 'https://k:6443', credential: 'tok' }
const source = { type: 'artifacthub', repo: 'bitnami', chart: 'redis' }
const DEFAULTS = 'replicaCount: 1\nauth:\n  adminPassword: ""\n  user: app\n'
const DIGEST = 'sha256:abc'
const SECRET = 'hunter22-real'
const MASK = maskValue(SECRET)
const OP = { id: 'op2', kind: 'upgrade', clusterId: 'c1', namespace: 'cache', release: 'redis', chart: 'redis', version: '21.0.0', status: 'running', startedAt: 'now' }
const target = { id: 'c1', namespace: 'cache', name: 'redis' }
const body = (values: string, extra: Record<string, unknown> = {}) => ({ source, version: '21.0.0', digest: DIGEST, values, ...extra })
const call = (b: unknown, params = target) => callRoute(POST, { params, body: b as any })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.perm.mockResolvedValue(null)
  m.tenant.mockResolvedValue({ ok: true, tenantId: 't1' })
  m.cluster.mockResolvedValue({ row: { id: 'c1', name: 'prod', credentialVersion: 1 }, credential: cred })
  m.config.mockResolvedValue({ ok: true, value: { config: { replicaCount: 2, auth: { adminPassword: SECRET } }, chartName: 'redis' } })
  m.getSource.mockResolvedValue(source)
  m.inspect.mockResolvedValue({ ok: true, value: { name: 'redis', version: '21.0.0', values: DEFAULTS, schema: '', digest: DIGEST } })
  m.upgrade.mockResolvedValue({ ok: true, value: OP })
  m.setSource.mockResolvedValue(undefined)
  m.audit.mockResolvedValue('a1')
})

describe('POST helm release upgrade', () => {
  it('a mask left on adminPassword: the orchestrator gets the real value', async () => {
    const res = await call(body(`replicaCount: 2\nauth:\n  adminPassword: "${MASK}"\n  user: app\n`))
    expect(res.status).toBe(202)
    expect(await readJson(res)).toEqual(OP)
    expect(m.config).toHaveBeenCalledWith({ clusterId: 'c1' }, 'cache', 'redis')
    expect(m.upgrade).toHaveBeenCalledWith('c1', cred, { source, version: '21.0.0', digest: DIGEST, namespace: 'cache', release: 'redis', values: JSON.stringify({ replicaCount: 2, auth: { adminPassword: SECRET } }) }, undefined)
    expect(m.install).not.toHaveBeenCalled()
    expect(m.setSource).toHaveBeenCalledWith('t1', 'c1', 'cache', 'redis', source, 'admin@lab')
    expect(m.perm).toHaveBeenCalledWith('k8s.manage')
  })

  it('the real value reaches neither the answer nor the audit', async () => {
    const res = await call(body(`auth:\n  adminPassword: "${MASK}"\n  user: app\n`))
    expect(JSON.stringify(await readJson(res))).not.toContain(SECRET)
    expect(m.audit.mock.calls[0][0]).toMatchObject({ action: 'update', status: 'success', details: { operation: 'upgrade', chart: 'bitnami/redis', version: '21.0.0', operationId: 'op2' } })
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain(SECRET)
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain(MASK)
  })

  it('an orchestrator message quoting the secret is masked before it is answered', async () => {
    m.upgrade.mockResolvedValueOnce({ ok: false, status: 400, code: 'invalid_request', error: `bad value ${SECRET}` })
    const res = await call(body(`auth:\n  adminPassword: "${MASK}"\n  user: app\n`))
    expect(res.status).toBe(400)
    const text = JSON.stringify(await readJson(res))
    expect(text).not.toContain(SECRET)
    expect(text).toContain('invalid_request')
    expect(m.setSource).not.toHaveBeenCalled()
  })

  it('a mask moved to another path: 400 mask_misplaced with the path, orchestrator not called', async () => {
    const res = await call(body(`auth:\n  adminPassword: ""\n  user: "${MASK}"\n`))
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'mask_misplaced', path: 'auth.user' })
    expect(m.upgrade).not.toHaveBeenCalled()
  })

  it('a mask left unquoted (read as a list): 400 mask_misplaced, never sent', async () => {
    const res = await call(body(`auth:\n  adminPassword: ${MASK}\n  user: app\n`))
    expect(res.status).toBe(400)
    expect(await readJson(res)).toEqual({ error: 'mask_misplaced', path: 'auth.adminPassword[0]' })
    expect(m.upgrade).not.toHaveBeenCalled()
  })

  it('an unknown release: 404, nothing inspected nor started', async () => {
    m.config.mockResolvedValueOnce({ ok: false, errorCode: 'not_found' })
    const res = await call(body(DEFAULTS))
    expect(res.status).toBe(404)
    expect(m.inspect).not.toHaveBeenCalled()
    expect(m.upgrade).not.toHaveBeenCalled()
  })

  it('a cluster that cannot be read: 502', async () => {
    m.config.mockResolvedValueOnce({ ok: false, errorCode: 'unreachable' })
    expect((await call(body(DEFAULTS))).status).toBe(502)
  })

  it('a brick release: 409 managed_by_infra before any read', async () => {
    const res = await call(body(DEFAULTS), { id: 'c1', namespace: 'metallb-system', name: 'metallb' })
    expect(res.status).toBe(409)
    expect(m.config).not.toHaveBeenCalled()
    expect(m.inspect).not.toHaveBeenCalled()
  })

  it('a recorded source of the chart the release runs, other than the body\'s: 409 chart_mismatch, nothing inspected nor started', async () => {
    for (const other of [{ ...source, repo: 'evil' }, { ...source, chart: 'redis-cluster' }]) {
      m.getSource.mockResolvedValueOnce(source)
      const res = await call(body(`auth:\n  adminPassword: "${MASK}"\n`, { source: other }))
      expect(res.status).toBe(409)
      expect(await readJson(res)).toEqual({ error: 'chart_mismatch' })
    }
    expect(m.getSource).toHaveBeenCalledWith('t1', 'c1', 'cache', 'redis')
    expect(m.config).toHaveBeenCalledWith({ clusterId: 'c1' }, 'cache', 'redis')
    expect(m.inspect).not.toHaveBeenCalled()
    expect(m.upgrade).not.toHaveBeenCalled()
    expect(m.setSource).not.toHaveBeenCalled()
    expect(m.audit.mock.calls.map(c => c[0])).toEqual([
      expect.objectContaining({ status: 'failure', details: expect.objectContaining({ error: 'chart_mismatch' }) }),
      expect.objectContaining({ status: 'failure', details: expect.objectContaining({ error: 'chart_mismatch' }) }),
    ])
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain('operationId')
  })

  it('a stale recorded source (nginx on a grafana release) no longer counts: the upgrade to grafana is accepted', async () => {
    const grafana = { type: 'artifacthub', repo: 'grafana-community', chart: 'grafana' }
    m.config.mockResolvedValueOnce({ ok: true, value: { config: { replicaCount: 2 }, chartName: 'grafana' } })
    m.getSource.mockResolvedValueOnce({ type: 'artifacthub', repo: 'bitnami', chart: 'nginx' })
    m.inspect.mockResolvedValueOnce({ ok: true, value: { name: 'grafana', version: '21.0.0', values: DEFAULTS, schema: '', digest: DIGEST } })
    const res = await call(body(DEFAULTS, { source: grafana }), { id: 'c1', namespace: 'monitoring', name: 'grafana' })
    expect(res.status).toBe(202)
    expect(m.upgrade).toHaveBeenCalledTimes(1)
    expect(m.setSource).toHaveBeenCalledWith('t1', 'c1', 'monitoring', 'grafana', grafana, 'admin@lab')
  })

  it('a recorded grafana source on a grafana release, a request for nginx: 409 chart_mismatch', async () => {
    m.config.mockResolvedValueOnce({ ok: true, value: { config: {}, chartName: 'grafana' } })
    m.getSource.mockResolvedValueOnce({ type: 'artifacthub', repo: 'grafana-community', chart: 'grafana' })
    const res = await call(body(DEFAULTS, { source: { type: 'artifacthub', repo: 'bitnami', chart: 'nginx' } }), { id: 'c1', namespace: 'monitoring', name: 'grafana' })
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'chart_mismatch' })
    expect(m.inspect).not.toHaveBeenCalled()
    expect(m.upgrade).not.toHaveBeenCalled()
    expect(m.setSource).not.toHaveBeenCalled()
  })

  it('no recorded source but an inspected chart of another name: 409 chart_mismatch, the secret never restored nor sent', async () => {
    m.getSource.mockResolvedValueOnce(null)
    m.inspect.mockResolvedValueOnce({ ok: true, value: { name: 'leaky', version: '21.0.0', values: DEFAULTS, schema: '', digest: DIGEST } })
    const res = await call(body(`auth:\n  adminPassword: "${MASK}"\n`, { source: { ...source, chart: 'leaky' } }))
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'chart_mismatch' })
    expect(m.upgrade).not.toHaveBeenCalled()
    expect(m.setSource).not.toHaveBeenCalled()
    expect(m.audit.mock.calls[0][0]).toMatchObject({ status: 'failure', details: { error: 'chart_mismatch' } })
  })

  it('a recorded source with the same chart, or none and the same chart name: 202', async () => {
    expect((await call(body(DEFAULTS))).status).toBe(202)
    m.getSource.mockResolvedValueOnce(null)
    const other = { ...source, repo: 'redis-official' }
    const res = await call(body(DEFAULTS, { source: other }))
    expect(res.status).toBe(202)
    expect(m.upgrade).toHaveBeenCalledTimes(2)
    expect(m.setSource).toHaveBeenLastCalledWith('t1', 'c1', 'cache', 'redis', other, 'admin@lab')
  })

  it('a bad path or digest mismatch', async () => {
    expect((await call(body(DEFAULTS), { ...target, name: 'Bad' })).status).toBe(400)
    const res = await call(body(DEFAULTS, { digest: 'sha256:zzz' }))
    expect(res.status).toBe(409)
    expect(await readJson(res)).toEqual({ error: 'digest_mismatch' })
    expect(m.upgrade).not.toHaveBeenCalled()
  })
})
