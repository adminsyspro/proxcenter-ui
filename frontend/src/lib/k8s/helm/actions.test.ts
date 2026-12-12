import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchMock = vi.fn()
vi.mock('@/lib/orchestrator/client', async () => {
  const path = await import('@/lib/orchestrator/path')
  return {
    orchestratorFetch: (...a: any[]) => fetchMock(...a),
    orchestratorPath: path.orchestratorPath,
    parseOrchestratorError: (e: unknown) => {
      const m = /^Orchestrator (\d+): ([\s\S]*)$/.exec((e as Error).message)
      if (!m) return null
      const body = JSON.parse(m[2])
      return { status: Number(m[1]), message: body.error, details: body }
    },
  }
})

import { startHelmRollback, startHelmUninstall, getHelmOperation, startReleaseInstall, startReleaseUpgrade, RELEASE_INSTALL_TIMEOUT_MS } from './actions'

const cred: any = { apiServerUrl: 'https://10.42.0.85:6443', credentialType: 'token', credential: 'tok', caDataPem: 'PEM', insecureSkipTlsVerify: false, contextName: 'x' }
const op = { id: 'op1', kind: 'rollback', clusterId: 'c1', namespace: 'web', release: 'shop', status: 'running', startedAt: 'now' }

beforeEach(() => fetchMock.mockReset().mockResolvedValue(op))

describe('helm actions', () => {
  it('sends the cluster access and the target, never the context name', async () => {
    expect(await startHelmRollback('c1', cred, 'web', 'shop', 2)).toEqual({ ok: true, value: op })
    expect(fetchMock).toHaveBeenCalledWith('/k8s/helm/rollback', {
      method: 'POST',
      body: { cluster: { clusterId: 'c1', server: 'https://10.42.0.85:6443', credentialType: 'token', credential: 'tok', caData: 'PEM' }, namespace: 'web', release: 'shop', revision: 2 },
    })
    await startHelmUninstall('c1', { ...cred, caDataPem: undefined, insecureSkipTlsVerify: true, tlsServerName: 'k8s.lab' }, 'web', 'shop', true)
    expect(fetchMock.mock.calls[1][1].body).toEqual({
      cluster: { clusterId: 'c1', server: 'https://10.42.0.85:6443', credentialType: 'token', credential: 'tok', serverName: 'k8s.lab', insecure: true }, namespace: 'web', release: 'shop', keepHistory: true,
    })
    await getHelmOperation('11111111-2222-3333-4444-555555555555')
    expect(fetchMock.mock.calls[2]).toEqual(['/k8s/helm/operations/11111111-2222-3333-4444-555555555555', {}])
  })
  it('relays the orchestrator refusal with its code, 502 when it cannot be reached', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 409: {"error":"busy","code":"release_busy"}'))
    expect(await startHelmRollback('c1', cred, 'web', 'shop', 2)).toEqual({ ok: false, status: 409, code: 'release_busy', error: 'busy' })
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 400: {"error":"bad"}'))
    expect(await startHelmRollback('c1', cred, 'web', 'shop', 2)).toMatchObject({ status: 400, code: 'invalid_request' })
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator unavailable'))
    expect(await getHelmOperation('11111111-2222-3333-4444-555555555555')).toEqual({ ok: false, status: 502, code: 'orchestrator_unavailable', error: 'Orchestrator unavailable' })
    fetchMock.mockRejectedValueOnce('weird')
    expect(await getHelmOperation('11111111-2222-3333-4444-555555555555')).toMatchObject({ status: 502, error: 'orchestrator unavailable' })
  })
  it('waits for the install longer than the orchestrator\'s 15 s name check, less than the 30 s default', () => {
    expect(RELEASE_INSTALL_TIMEOUT_MS).toBe(20_000)
  })
  it('starts an install or an upgrade of a catalog chart with the values as given', async () => {
    const req = { source: { type: 'artifacthub' as const, repo: 'bitnami', chart: 'redis' }, version: '20.1.0', digest: 'sha256:x', namespace: 'cache', release: 'redis', values: '{"a":1}' }
    await startReleaseInstall('c1', cred, req)
    expect(fetchMock).toHaveBeenLastCalledWith('/k8s/helm/release/install', {
      method: 'POST',
      body: { cluster: { clusterId: 'c1', server: 'https://10.42.0.85:6443', credentialType: 'token', credential: 'tok', caData: 'PEM' }, ...req },
      timeout: RELEASE_INSTALL_TIMEOUT_MS,
    })
    await startReleaseUpgrade('c1', cred, req)
    expect(fetchMock.mock.calls.at(-1)![0]).toBe('/k8s/helm/release/upgrade')
    expect(fetchMock.mock.calls.at(-1)![1].body).toMatchObject(req)
    expect(fetchMock.mock.calls.at(-1)![1].timeout).toBeUndefined()
    fetchMock.mockRejectedValueOnce(new Error('Orchestrator 409: {"error":"exists","code":"release_exists"}'))
    expect(await startReleaseInstall('c1', cred, req)).toEqual({ ok: false, status: 409, code: 'release_exists', error: 'exists' })
  })
})
