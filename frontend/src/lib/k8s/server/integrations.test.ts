import { describe, it, expect, vi, beforeEach } from 'vitest'

const apis = { getAPIVersions: vi.fn(), listServiceForAllNamespaces: vi.fn() }
let buildOk = true
vi.mock('./client', () => ({ buildKubeClient: () => (buildOk ? { ok: true, makeApiClient: () => apis } : { ok: false }) }))
const projectNamespaces = vi.hoisted(() => vi.fn())
vi.mock('@/lib/k8s/projects/repository', () => ({ projectNamespaceNames: (...a: unknown[]) => projectNamespaces(...a) }))

import { detectIntegrations, detectProjectIntegrations, clearIntegrationCache, openCostTarget, prometheusTarget, relayService } from './integrations'
import { clearDiscoveryCache } from './discovery'

const input: any = { clusterId: 'c1', credentialVersion: 1 }

beforeEach(() => {
  projectNamespaces.mockReset().mockResolvedValue(new Set())
  buildOk = true
  clearDiscoveryCache()
  clearIntegrationCache()
  apis.getAPIVersions.mockReset()
  apis.listServiceForAllNamespaces.mockReset().mockResolvedValue({ items: [] })
})

describe('detectIntegrations', () => {
  it('says which components the served API groups reveal', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'aquasecurity.github.io', preferredVersion: { version: 'v1alpha1' } }, { name: 'apps', versions: [{ version: 'v1' }] }, { name: 'policies.kyverno.io', preferredVersion: { version: 'v1' } }] })
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: true, opencost: false, hubble: false, istio: false, kyverno: true } })
    clearDiscoveryCache()
    clearIntegrationCache()
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'apps' }] })
    apis.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => (labelSelector === 'app.kubernetes.io/name=opencost'
      ? { items: [{ metadata: { namespace: 'opencost', name: 'opencost' }, spec: { ports: [{ port: 9003 }] } }] }
      : { items: [{ metadata: { namespace: 'kube-system', name: 'hubble-relay' }, spec: { selector: { 'k8s-app': 'hubble-relay' } } }] }))
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: true, hubble: true, istio: false, kyverno: false } })
    expect(apis.listServiceForAllNamespaces).toHaveBeenCalledWith({ labelSelector: 'app.kubernetes.io/name=opencost', limit: 10 })
    expect(apis.listServiceForAllNamespaces).toHaveBeenCalledWith({ labelSelector: 'k8s-app=hubble-relay', limit: 10 })
    // Cached: no list again within five minutes (two lists for each of the two reads above).
    await detectIntegrations(input)
    expect(apis.listServiceForAllNamespaces).toHaveBeenCalledTimes(4)
  })
  it('still answers when Services may not be listed', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [] })
    apis.listServiceForAllNamespaces.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: false, hubble: false, istio: false, kyverno: false } })
  })
  it('says Istio when the cluster serves its API and a Prometheus is found, the one in istio-system first', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'networking.istio.io', preferredVersion: { version: 'v1' } }] })
    apis.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => (labelSelector === 'app=prometheus'
      ? { items: [{ metadata: { namespace: 'monitoring', name: 'prom' }, spec: { ports: [{ name: 'web', port: 8080 }] } }, { metadata: { namespace: 'istio-system', name: 'prometheus' }, spec: { ports: [{ port: 9090 }] } }] }
      : { items: [] }))
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: false, hubble: false, istio: true, kyverno: false } })
    clearIntegrationCache()
    apis.listServiceForAllNamespaces.mockResolvedValue({ items: [] })
    expect((await detectIntegrations(input)).value?.istio).toBe(false)
  })
  it('never takes a source from a namespace a project holds: its members could stand in for it with a labelled Service', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'networking.istio.io', preferredVersion: { version: 'v1' } }] })
    projectNamespaces.mockResolvedValue(new Set(['team-a']))
    const inProject = (name: string, port: number) => ({ metadata: { namespace: 'team-a', name }, spec: { selector: { app: name }, ports: [{ name: 'http', port }] } })
    apis.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => {
      if (labelSelector === 'app.kubernetes.io/name=opencost') return { items: [inProject('opencost', 9003)] }
      if (labelSelector === 'k8s-app=hubble-relay') return { items: [inProject('hubble-relay', 80)] }
      return { items: [inProject('prometheus', 9090)] }
    })
    expect(await detectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: false, hubble: false, istio: false, kyverno: false } })
    expect(projectNamespaces).toHaveBeenCalledWith('c1')
    // The real one, in a namespace no project holds, is still found behind it.
    clearIntegrationCache()
    apis.listServiceForAllNamespaces.mockImplementation(async ({ labelSelector }: { labelSelector: string }) => (labelSelector === 'app.kubernetes.io/name=opencost'
      ? { items: [inProject('opencost', 9003), { metadata: { namespace: 'opencost', name: 'opencost' }, spec: { ports: [{ port: 9003 }] } }] }
      : { items: [] }))
    expect((await detectIntegrations(input)).value?.opencost).toBe(true)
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

describe('detectProjectIntegrations', () => {
  it('tells a project member only whether Kyverno runs, from discovery alone', async () => {
    apis.getAPIVersions.mockResolvedValue({ groups: [{ name: 'aquasecurity.github.io', preferredVersion: { version: 'v1alpha1' } }, { name: 'policies.kyverno.io', preferredVersion: { version: 'v1' } }] })
    expect(await detectProjectIntegrations(input)).toEqual({ ok: true, value: { trivy: false, opencost: false, hubble: false, istio: false, kyverno: true } })
    expect(apis.listServiceForAllNamespaces).not.toHaveBeenCalled()
  })

  it('answers the API error, and a credential it cannot use', async () => {
    apis.getAPIVersions.mockRejectedValue(Object.assign(new Error('x'), { code: 403 }))
    expect(await detectProjectIntegrations(input)).toEqual({ ok: false, errorCode: 'forbidden' })
    buildOk = false
    expect(await detectProjectIntegrations(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})
