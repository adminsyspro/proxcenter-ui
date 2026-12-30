import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTranslator } from 'next-intl'

import enMessages from '@/messages/en.json'
import { deployErrorText, startDeployment } from './startDeployment'

const t = createTranslator({ locale: 'en', messages: enMessages as any }) as any
const en = (enMessages as any).kubernetes.provision

afterEach(() => vi.unstubAllGlobals())

describe('deployErrorText', () => {
  it('keeps the texts it had: a validation sentence, taken VMIDs, a known code, the node quota', () => {
    expect(deployErrorText(t, 400, { error: 'invalid_request', message: 'bad gateway' })).toBe('The request was refused: bad gateway')
    expect(deployErrorText(t, 409, { error: 'vmid_taken', vmids: [131, 132] })).toMatch(/^VM ID 131, 132 is already used/)
    expect(deployErrorText(t, 409, { error: 'connection_busy' })).toBe(en.error.connection_busy)
    expect(deployErrorText(t, 400, { error: 'snippet_storage_shared' })).toBe(en.error.snippet_storage_shared)
    expect(deployErrorText(t, 403, { error: 'K8S_NODE_QUOTA', licensed: 10, used: 9, requested: 3 })).toMatch(/^Refused: 3 more Kubernetes nodes/)
  })

  it('words the refusals of the bricks with the sentence of the Bricks step', () => {
    expect(deployErrorText(t, 400, { error: 'no_storages' })).toBe(en.validation.csiStorageRequired)
    expect(deployErrorText(t, 400, { error: 'invalid_storage' })).toBe(en.validation.csiStorageRequired)
    expect(deployErrorText(t, 400, { error: 'invalid_range', reason: 'reversed' })).toBe(en.validation.metallbRangeInvalid)
    expect(deployErrorText(t, 400, { error: 'range_conflict', reason: 'reserved', address: '10.0.0.5' })).toBe(en.validation.metallbRangeConflict)
  })

  it('words the refusals of the guards: licence, connection, vDC tenant, permission', () => {
    expect(deployErrorText(t, 403, { error: 'Feature not licensed', feature: 'kubernetes' })).toBe(en.error.unlicensed)
    expect(deployErrorText(t, 403, { error: 'Enterprise feature' })).toBe(en.error.unlicensed)
    expect(deployErrorText(t, 404, { error: 'connection_not_found' })).toBe(en.error.connection_not_found)
    expect(deployErrorText(t, 403, { error: 'tenant_vdc_unsupported' })).toBe(en.error.tenant_vdc_unsupported)
    expect(deployErrorText(t, 403, { error: 'Permission denied: vm.create' })).toBe(en.error.forbidden)
    expect(deployErrorText(t, 403, { error: 'Forbidden' })).toBe(en.error.forbidden)
  })

  it('falls back on the HTTP status when the code is unknown or missing', () => {
    expect(deployErrorText(t, 401, { error: 'Unauthenticated' })).toBe(en.error.session)
    expect(deployErrorText(t, 404, { error: 'not_found' })).toBe(en.error.not_found)
    expect(deployErrorText(t, 404, {})).toBe(en.error.not_found)
    expect(deployErrorText(t, 409, { error: 'conflict' })).toBe(en.error.conflict)
    expect(deployErrorText(t, 409, null)).toBe(en.error.conflict)
    expect(deployErrorText(t, 500, {})).toBe('ProxCenter hit an error while starting the deployment (HTTP 500). The ProxCenter logs give the cause.')
    expect(deployErrorText(t, 503, { error: 'whatever' })).toMatch(/\(HTTP 503\)/)
    expect(deployErrorText(t, 400, { error: 'distro must be "talos", "k3s", "rke2", or "kubeadm"' })).toBe(en.error.generic)
  })

  it('never reads a code from the prototype of an object', () => {
    expect(deployErrorText(t, 400, { error: 'constructor' })).toBe(en.error.generic)
    expect(deployErrorText(t, 400, { error: 42 })).toBe(en.error.generic)
  })
})

describe('startDeployment', () => {
  const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

  it('sends the request with an idempotency key, also without randomUUID (plain HTTP), and returns the run', async () => {
    vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => a.fill(1) })
    const fetchMock = answer(202, { runId: 'run-1', status: 'pending' })
    vi.stubGlobal('fetch', fetchMock)

    await expect(startDeployment(t, { clusterName: 'c1' })).resolves.toEqual({ ok: true, runId: 'run-1' })

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/k8s/clusters/provision')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['X-Idempotency-Key']).toBe('01'.repeat(16))
    expect(init.body).toBe(JSON.stringify({ clusterName: 'c1' }))
  })

  it('a new key for each call', async () => {
    const fetchMock = answer(202, { runId: 'run-1' })
    vi.stubGlobal('fetch', fetchMock)

    await startDeployment(t, {})
    await startDeployment(t, {})

    const keys = fetchMock.mock.calls.map(c => ((c as unknown as [string, RequestInit])[1].headers as Record<string, string>)['X-Idempotency-Key'])
    expect(keys[0]).not.toBe(keys[1])
  })

  it('words a refusal from the answer', async () => {
    vi.stubGlobal('fetch', answer(400, { error: 'range_conflict', reason: 'reserved' }))

    await expect(startDeployment(t, {})).resolves.toEqual({ ok: false, error: en.validation.metallbRangeConflict })
  })

  it('an answer that is not JSON reads by its status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Bad Gateway</html>', { status: 502 })))

    await expect(startDeployment(t, {})).resolves.toEqual({ ok: false, error: expect.stringMatching(/\(HTTP 502\)/) })
  })

  it('a 202 without a run is not a success', async () => {
    vi.stubGlobal('fetch', answer(202, {}))

    await expect(startDeployment(t, {})).resolves.toEqual({ ok: false, error: en.error.generic })
  })

  it('a request that never reached ProxCenter says so', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))

    await expect(startDeployment(t, {})).resolves.toEqual({ ok: false, error: en.error.network })
  })
})
