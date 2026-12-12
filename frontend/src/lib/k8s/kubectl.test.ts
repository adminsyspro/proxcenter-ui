import { beforeEach, describe, expect, it, vi } from 'vitest'

const orchestratorFetch = vi.fn()
vi.mock('@/lib/orchestrator/client', async () => {
  const real = await vi.importActual<typeof import('@/lib/orchestrator/client')>('@/lib/orchestrator/client')
  return { ...real, orchestratorFetch: (...a: unknown[]) => orchestratorFetch(...a) }
})

import { runKubectl } from './kubectl'

const cred = { credentialType: 'token', credential: 't', apiServerUrl: 'https://10.0.0.1:6443', caDataPem: 'CA' } as never

beforeEach(() => vi.clearAllMocks())

describe('runKubectl', () => {
  it('sends the access, the line and the namespace, and waits past the 30 s of a command', async () => {
    orchestratorFetch.mockResolvedValue({ output: 'ok', exitCode: 0, durationMs: 5 })
    expect(await runKubectl('c1', cred, 'get pods', 'shop')).toEqual({ ok: true, value: { output: 'ok', exitCode: 0, durationMs: 5 } })
    expect(orchestratorFetch).toHaveBeenCalledWith('/k8s/kubectl/run', {
      method: 'POST',
      body: { cluster: { clusterId: 'c1', server: 'https://10.0.0.1:6443', credentialType: 'token', credential: 't', caData: 'CA' }, command: 'get pods', namespace: 'shop' },
      timeout: 45_000,
    })
  })

  it('says the orchestrator does not answer when the call fails without an answer', async () => {
    orchestratorFetch.mockRejectedValue(new Error('fetch failed'))
    expect(await runKubectl('c1', cred, 'get pods')).toEqual({ ok: false, status: 502, code: 'orchestrator_unavailable', error: 'The orchestrator does not answer.' })
  })
})
