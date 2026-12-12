import { beforeEach, describe, expect, it, vi } from 'vitest'

const requireHelmCluster = vi.fn()
const runKubectl = vi.fn()
const audit = vi.fn()

vi.mock('@/lib/k8s/helm/routeAccess', () => ({ requireHelmCluster: (...a: unknown[]) => requireHelmCluster(...a) }))
vi.mock('@/lib/k8s/kubectl', () => ({ runKubectl: (...a: unknown[]) => runKubectl(...a) }))
vi.mock('@/lib/audit', () => ({ audit: (...a: unknown[]) => audit(...a) }))

import { POST } from './route'

const ctx = { params: Promise.resolve({ id: 'c1' }) }
const post = (body: unknown) => POST(new Request('http://x/api/v1/k8s/clusters/c1/kubectl', { method: 'POST', body: JSON.stringify(body) }), ctx)
const cred = { credentialType: 'token', credential: 't', apiServerUrl: 'https://10.0.0.1:6443' }

beforeEach(() => {
  vi.clearAllMocks()
  requireHelmCluster.mockResolvedValue({ ok: true, clusterId: 'c1', clusterName: 'prod', credential: cred, input: {} })
})

describe('POST /api/v1/k8s/clusters/[id]/kubectl', () => {
  it('runs the command with k8s.manage and audits it with its exit code', async () => {
    runKubectl.mockResolvedValue({ ok: true, value: { output: 'NAME\nweb\n', exitCode: 0, durationMs: 40 } })
    const res = await post({ command: ' get pods ', namespace: 'shop' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ output: 'NAME\nweb\n', exitCode: 0, durationMs: 40 })
    expect(requireHelmCluster).toHaveBeenCalledWith('c1', 'k8s.manage')
    expect(runKubectl).toHaveBeenCalledWith('c1', cred, 'get pods', 'shop')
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
})
