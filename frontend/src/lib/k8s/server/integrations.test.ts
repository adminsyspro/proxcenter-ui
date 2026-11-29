import { describe, it, expect, vi, beforeEach } from 'vitest'

const apis = { getAPIVersions: vi.fn() }
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => apis } : { ok: false }) }))

import { detectIntegrations } from './integrations'
import { clearDiscoveryCache } from './discovery'

const input: any = { clusterId: 'c1', credentialVersion: 1 }

beforeEach(() => {
  buildOk = true
  clearDiscoveryCache()
  apis.getAPIVersions.mockReset()
})

describe('detectIntegrations', () => {
  it('says which components the served API groups reveal', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'aquasecurity.github.io', preferredVersion: { version: 'v1alpha1' } }, { name: 'apps', versions: [{ version: 'v1' }] }] })
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: true } })
    clearDiscoveryCache()
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'apps' }] })
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false } })
  })
  it('answers the discovery failure and a client that cannot be built', async () => {
    apis.getAPIVersions.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await detectIntegrations(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await detectIntegrations(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})
