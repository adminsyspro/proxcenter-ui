import { beforeEach, describe, expect, it, vi } from 'vitest'

const requireHelmCluster = vi.fn()
const runKubectl = vi.fn()
const audit = vi.fn()
const clusterDenied = vi.fn()
const principal = vi.fn()
const actAsUser = vi.fn()

vi.mock('@/lib/k8s/helm/routeAccess', () => ({ requireHelmCluster: (...a: unknown[]) => requireHelmCluster(...a) }))
vi.mock('@/lib/k8s/kubectl', () => ({ runKubectl: (...a: unknown[]) => runKubectl(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => audit(...a) }))
vi.mock('@/lib/k8s/requireK8sPermission', () => ({ requireK8sClusterPermission: (...a: unknown[]) => clusterDenied(...a) }))
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => principal() }))
vi.mock('@/lib/k8s/relay/actAs', () => ({ actAsUser: (...a: unknown[]) => actAsUser(...a) }))

import { POST } from './route'

const ctx = { params: Promise.resolve({ id: 'c1' }) }
const post = (body: unknown) => POST(new Request('http://x/api/v1/k8s/clusters/c1/kubectl', { method: 'POST', body: JSON.stringify(body) }), ctx)
const cred = { credentialType: 'token', credential: 't', apiServerUrl: 'https://10.0.0.1:6443' }

beforeEach(() => {
  vi.clearAllMocks()
  requireHelmCluster.mockResolvedValue({ ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'prod', credential: cred, input: {}, scope: { all: true } })
  clusterDenied.mockResolvedValue(null)
  principal.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', userEmail: 'ann@example.com', tenantId: 't1' } })
})

const AS = { user: 'proxcenter:user:ann@example.com', groups: ['proxcenter:ns:shop:edit'] }
const member = () => requireHelmCluster.mockResolvedValue({
  ok: true, tenantId: 't1', clusterId: 'c1', clusterName: 'prod', credential: cred, input: {},
  scope: { all: false, namespaces: new Set(['shop']), projects: [] },
})

describe('POST /api/v1/k8s/clusters/[id]/kubectl', () => {
  it('runs the command with k8s.manage and audits it with its exit code', async () => {
    runKubectl.mockResolvedValue({ ok: true, value: { output: 'NAME\nweb\n', exitCode: 0, durationMs: 40 } })
    const res = await post({ command: ' get pods ', namespace: 'shop' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ output: 'NAME\nweb\n', exitCode: 0, durationMs: 40 })
    expect(requireHelmCluster).toHaveBeenCalledWith('c1', 'k8s.view', { projects: true })
    expect(clusterDenied).toHaveBeenCalledWith('k8s.manage', 'c1')
    // ProxCenter's own credential: no identity carried.
    expect(runKubectl).toHaveBeenCalledWith('c1', cred, 'get pods', 'shop', undefined)
    expect(actAsUser).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'execute', resourceType: 'kubernetesCluster', resourceId: 'c1', resourceName: 'prod', status: 'success',
      details: { command: 'get pods', namespace: 'shop', exitCode: 0 },
    }))
  })

  it('audits a failed or timed-out command as a failure, and answers its output', async () => {
    runKubectl.mockResolvedValue({ ok: true, value: { output: 'partial', exitCode: 124, timedOut: true, durationMs: 30000 } })
    const res = await post({ command: 'rollout status deploy/web' })
    expect(res.status).toBe(200)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: { command: 'rollout status deploy/web', exitCode: 124, timedOut: true } }))
  })

  it('answers the refusal of the orchestrator with its code, audited', async () => {
    runKubectl.mockResolvedValue({ ok: false, status: 400, code: 'not_allowed', error: '"exec" is not available in this console.' })
    const res = await post({ command: 'exec web -- sh' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'not_allowed', message: '"exec" is not available in this console.' })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', details: { command: 'exec web -- sh', error: 'not_allowed' } }))
  })

  it('refuses an empty or oversized line and a bad namespace before any access check', async () => {
    for (const body of [{}, { command: '   ' }, { command: 'x'.repeat(4097) }, { command: 'get pods', namespace: 'Bad_NS' }]) {
      expect((await post(body)).status).toBe(400)
    }
    expect(requireHelmCluster).not.toHaveBeenCalled()
    expect(runKubectl).not.toHaveBeenCalled()
  })

  it('returns the access refusal untouched, runs nothing, and the refusal is journaled once', async () => {
    requireHelmCluster.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await post({ command: 'get pods' })).status).toBe(403)
    expect(runKubectl).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'execute', resourceType: 'kubernetesCluster', resourceId: 'c1', status: 'failure' }))
  })

  it('a project member runs the console as itself, audited with who it acted as', async () => {
    member()
    actAsUser.mockResolvedValue({ ok: true, as: AS, grants: { cluster: null, namespaces: { shop: 'edit' } } })
    runKubectl.mockResolvedValue({ ok: true, value: { output: 'ok', exitCode: 0, durationMs: 5 } })
    expect((await post({ command: 'get pods', namespace: 'shop' })).status).toBe(200)
    expect(clusterDenied).not.toHaveBeenCalled()
    expect(actAsUser).toHaveBeenCalledWith('t1', 'c1', { id: 'u1', email: 'ann@example.com' })
    expect(runKubectl).toHaveBeenCalledWith('c1', cred, 'get pods', 'shop', AS)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ details: { command: 'get pods', namespace: 'shop', actingAs: AS.user, exitCode: 0 } }))
  })

  it('a cluster-wide reader without k8s.manage acts as itself too', async () => {
    clusterDenied.mockResolvedValue(new Response(null, { status: 403 }))
    actAsUser.mockResolvedValue({ ok: true, as: { user: AS.user, groups: ['proxcenter:cluster-view'] }, grants: { cluster: 'view', namespaces: {} } })
    runKubectl.mockResolvedValue({ ok: true, value: { output: 'ok', exitCode: 0, durationMs: 5 } })
    expect((await post({ command: 'get nodes' })).status).toBe(200)
    expect(runKubectl).toHaveBeenCalledWith('c1', cred, 'get nodes', undefined, { user: AS.user, groups: ['proxcenter:cluster-view'] })
  })

  it('runs nothing when the cluster does not let users act as themselves, with the reason', async () => {
    member()
    actAsUser.mockResolvedValue({ ok: false, status: 403, code: 'impersonation_off' })
    const res = await post({ command: 'get pods' })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'impersonation_off' })
    expect(runKubectl).not.toHaveBeenCalled()
  })

  it('never acts as anyone for a caller without a user session', async () => {
    member()
    principal.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 't1' } })
    expect((await post({ command: 'get pods' })).status).toBe(403)
    expect(actAsUser).not.toHaveBeenCalled()
    expect(runKubectl).not.toHaveBeenCalled()
  })
})
