import { describe, it, expect, vi, beforeEach } from 'vitest'

const apis = { getAPIVersions: vi.fn(), listServiceForAllNamespaces: vi.fn() }
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => apis } : { ok: false }) }))

import { detectIntegrations, clearIntegrationCache, openCostTarget, prometheusTarget, relayService } from './integrations'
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
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: true, opencost: false, hubble: false, istio: false } })
    clearDiscoveryCache()
    clearIntegrationCache()
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'apps' }] })
    apis.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => (labelSelector === 'app.kubernetes.io/name=opencost'
      ? { items: [{ metadata: { namespace: 'opencost', name: 'opencost' }, spec: { ports: [{ port: 9003 }] } }] }
      : { items: [{ metadata: { namespace: 'kube-system', name: 'hubble-relay' }, spec: { selector: { 'k8s-app': 'hubble-relay' } } }] }))
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: true, hubble: true, istio: false } })
    expect(apis.listServiceForAllNamespaces).toHaveBeenCalledWith({ labelSelector: 'app.kubernetes.io/name=opencost', limit: 10 })
    expect(apis.listServiceForAllNamespaces).toHaveBeenCalledWith({ labelSelector: 'k8s-app=hubble-relay', limit: 10 })
    // Cached: no list again within five minutes (two lists for each of the two reads above).
    await detectIntegrations(input)
    expect(apis.listServiceForAllNamespaces).toHaveBeenCalledTimes(4)
  })
  it('still answers when Services may not be listed', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [] })
    apis.listServiceForAllNamespaces.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: false, hubble: false, istio: false } })
  })
  it('says Istio when the cluster serves its API and a Prometheus is found, the one in istio-system first', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'networking.istio.io', preferredVersion: { version: 'v1' } }] })
    apis.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => (labelSelector === 'app=prometheus'
      ? { items: [{ metadata: { namespace: 'monitoring', name: 'prom' }, spec: { ports: [{ name: 'web', port: 8080 }] } }, { metadata: { namespace: 'istio-system', name: 'prometheus' }, spec: { ports: [{ port: 9090 }] } }] }
      : { items: [] }))
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: false, hubble: false, istio: true } })
    clearIntegrationCache()
    apis.listServiceForAllNamespaces.mockResolvedValue({ items: [] })
    expect((await detectIntegrations(input)).value?.istio).toBe(false)
  })
  it('finds the Prometheus HTTP port', () => {
    expect(prometheusTarget({ metadata: { namespace: 'm', name: 'p' }, spec: { ports: [{ name: 'http-web', port: 80 }] } })).toEqual({ namespace: 'm', service: 'p', port: 80 })
    expect(prometheusTarget({ metadata: { namespace: 'm', name: 'p' }, spec: { ports: [{ name: 'grpc', port: 10901 }] } })).toBeNull()
    expect(prometheusTarget({})).toBeNull()
  })
  it('reads the relay Service selector', () => {
    expect(relayService({ metadata: { namespace: 'kube-system' }, spec: { selector: { 'k8s-app': 'hubble-relay', tier: 'x' } } })).toEqual({ namespace: 'kube-system', selector: 'k8s-app=hubble-relay,tier=x' })
    expect(relayService({ metadata: { namespace: 'kube-system' }, spec: {} })).toBeNull()
    expect(relayService({ metadata: { namespace: 'kube-system' }, spec: { selector: {} } })).toBeNull()
    expect(relayService({})).toBeNull()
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
