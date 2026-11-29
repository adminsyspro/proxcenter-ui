import { describe, it, expect, vi, beforeEach } from 'vitest'

const apis = { getAPIVersions: vi.fn(), listServiceForAllNamespaces: vi.fn() }
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => apis } : { ok: false }) }))

import { detectIntegrations, clearIntegrationCache, openCostTarget } from './integrations'
import { clearDiscoveryCache } from './discovery'

const input: any = { clusterId: 'c1', credentialVersion: 1 }

beforeEach(() => {
  buildOk = true
  clearDiscoveryCache()
  clearIntegrationCache()
  apis.getAPIVersions.mockReset()
  apis.listServiceForAllNamespaces.mockReset().mockResolvedValue({ items: [] })
})

describe('detectIntegrations', () => {
  it('says which components the served API groups reveal', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'aquasecurity.github.io', preferredVersion: { version: 'v1alpha1' } }, { name: 'apps', versions: [{ version: 'v1' }] }] })
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: true, opencost: false } })
    clearDiscoveryCache()
    clearIntegrationCache()
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'apps' }] })
    apis.listServiceForAllNamespaces.mockResolvedValue({ items: [{ metadata: { namespace: 'opencost', name: 'opencost' }, spec: { ports: [{ port: 9003 }] } }] })
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: true } })
    expect(apis.listServiceForAllNamespaces).toHaveBeenCalledWith({ labelSelector: 'app.kubernetes.io/name=opencost', limit: 10 })
  })
  it('still answers when Services may not be listed', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [] })
    apis.listServiceForAllNamespaces.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: false } })
  })
  it('finds the OpenCost API port', () => {
    expect(openCostTarget({ metadata: { namespace: 'a', name: 'b' }, spec: { ports: [{ name: 'http', port: 9090 }] } })).toEqual({ namespace: 'a', service: 'b', port: 9090 })
    expect(openCostTarget({ metadata: { namespace: 'a', name: 'b' }, spec: { ports: [{ name: 'ui', port: 9090 }] } })).toBeNull()
    expect(openCostTarget({})).toBeNull()
  })
  it('answers the discovery failure and a client that cannot be built', async () => {
    apis.getAPIVersions.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await detectIntegrations(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await detectIntegrations(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})
