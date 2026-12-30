// What the explorer can show beyond Kubernetes itself. Components with custom
// resources are found from the API groups the cluster serves (one cached
// discovery call, see ./discovery); OpenCost, Hubble Relay and Prometheus
// (for Istio's metrics) are found by their Service label (cached as long). An
// integration appears only when its component is installed.

import { ApisApi, CoreV1Api } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { groupVersions } from './discovery'
import type { ProxyTarget } from './serviceProxy'
import { projectNamespaceNames } from '@/lib/k8s/projects/repository'

/** The API group each integration's custom resources live in. */
export const INTEGRATION_GROUPS = {
  trivy: 'aquasecurity.github.io',
  istio: 'networking.istio.io',
  kyverno: 'policies.kyverno.io',
} as const

export const OPENCOST_SELECTOR = 'app.kubernetes.io/name=opencost'
/** Cilium's chart and CLI label the relay's Service and pods alike. */
export const HUBBLE_RELAY_SELECTOR = 'k8s-app=hubble-relay'
const OPENCOST_API_PORT = 9003
const SERVICE_TTL_MS = 5 * 60_000
const PER_CALL_TIMEOUT_MS = 10_000

/** Prometheus as the common installs label it: Istio's addon and the community chart, then kube-prometheus-stack. */
export const PROMETHEUS_SELECTORS = ['app.kubernetes.io/name=prometheus', 'app=prometheus', 'operated-prometheus=true'] as const

export interface Integrations { trivy: boolean; opencost: boolean; hubble: boolean; istio: boolean; kyverno: boolean }

const services = new Map<string, { target: ProxyTarget | null; expiresAt: number }>()
const relays = new Map<string, { relay: RelayService | null; expiresAt: number }>()
const prometheuses = new Map<string, { target: ProxyTarget | null; expiresAt: number }>()

/** Hubble Relay's Service: where it runs and how its pods are selected. */
export interface RelayService {
  namespace: string
  selector: string
}

export function clearIntegrationCache(): void {
  services.clear()
  relays.clear()
  prometheuses.clear()
}

export function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/** The OpenCost API among a Service's ports: 9003, or the one named http. */
export function openCostTarget(svc: any): ProxyTarget | null {
  const namespace = svc?.metadata?.namespace
  const service = svc?.metadata?.name
  if (typeof namespace !== 'string' || typeof service !== 'string') return null
  const ports: any[] = Array.isArray(svc?.spec?.ports) ? svc.spec.ports : []
  const port = ports.find(p => p?.port === OPENCOST_API_PORT) ?? ports.find(p => p?.name === 'http')
  return port && Number.isInteger(port.port) ? { namespace, service, port: port.port } : null
}

/**
 * The Services of a list that no project's namespace holds. A data source is
 * found by its label, and a project member may create a Service with any
 * label in its namespaces: taken from there, its pod would answer for the
 * cluster's Prometheus, Hubble Relay or OpenCost (forged metrics, costs and
 * flows shown to everyone, the flows feeding the suggested NetworkPolicy) and
 * would receive every query. Throws when the projects cannot be read.
 */
export async function outsideProjects<T extends { metadata?: { namespace?: string } }>(clusterId: string, items: T[]): Promise<T[]> {
  if (items.length === 0) return items
  const held = await projectNamespaceNames(clusterId)
  return items.filter(i => typeof i?.metadata?.namespace === 'string' && !held.has(i.metadata.namespace))
}

const itemsOf = (list: any): any[] => (Array.isArray(list?.items) ? list.items : [])

/** Where the cluster's OpenCost API answers, or null when it has none. Throws the API error. */
export async function findOpenCost(input: BuildKubeClientInput, core: CoreV1Api): Promise<ProxyTarget | null> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = services.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.target
  const list: any = await withDeadline(core.listServiceForAllNamespaces({ labelSelector: OPENCOST_SELECTOR, limit: 10 }))
  const target = (await outsideProjects(input.clusterId, itemsOf(list))).map(openCostTarget).find((t: ProxyTarget | null) => t !== null) ?? null
  services.set(key, { target, expiresAt: Date.now() + SERVICE_TTL_MS })
  return target
}

/** The label selector of a Service's pods, or null when it selects none. */
export function relayService(svc: any): RelayService | null {
  const namespace = svc?.metadata?.namespace
  const sel = svc?.spec?.selector
  if (typeof namespace !== 'string' || !sel || typeof sel !== 'object') return null
  const pairs = Object.entries(sel).filter(([k, v]) => typeof k === 'string' && typeof v === 'string')
  return pairs.length ? { namespace, selector: pairs.map(([k, v]) => `${k}=${v}`).join(',') } : null
}

/** Hubble Relay's Service, or null when the cluster has none. Throws the API error. */
export async function findHubbleRelay(input: BuildKubeClientInput, core: CoreV1Api): Promise<RelayService | null> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = relays.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.relay
  const list: any = await withDeadline(core.listServiceForAllNamespaces({ labelSelector: HUBBLE_RELAY_SELECTOR, limit: 10 }))
  const relay = (await outsideProjects(input.clusterId, itemsOf(list))).map(relayService).find((r: RelayService | null) => r !== null) ?? null
  relays.set(key, { relay, expiresAt: Date.now() + SERVICE_TTL_MS })
  return relay
}

/** The Prometheus HTTP API among a Service's ports: 9090, else the one named http, web or http-web. */
export function prometheusTarget(svc: any): ProxyTarget | null {
  const namespace = svc?.metadata?.namespace
  const service = svc?.metadata?.name
  if (typeof namespace !== 'string' || typeof service !== 'string') return null
  const ports: any[] = Array.isArray(svc?.spec?.ports) ? svc.spec.ports : []
  const port = ports.find(p => p?.port === 9090) ?? ports.find(p => ['http', 'web', 'http-web'].includes(p?.name))
  return port && Number.isInteger(port.port) ? { namespace, service, port: port.port } : null
}

/**
 * The cluster's Prometheus, for Istio's metrics: the first selector that finds one, the one in istio-system
 * preferred (Istio's addon), or null when there is none. Throws the API error.
 */
export async function findPrometheus(input: BuildKubeClientInput, core: CoreV1Api): Promise<ProxyTarget | null> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = prometheuses.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.target
  let target: ProxyTarget | null = null
  for (const labelSelector of PROMETHEUS_SELECTORS) {
    const list: any = await withDeadline(core.listServiceForAllNamespaces({ labelSelector, limit: 20 }))
    const found = (await outsideProjects(input.clusterId, itemsOf(list))).map(prometheusTarget).filter((t: ProxyTarget | null): t is ProxyTarget => t !== null)
    target = found.find((t: ProxyTarget) => t.namespace === 'istio-system') ?? found[0] ?? null
    if (target) break
  }
  prometheuses.set(key, { target, expiresAt: Date.now() + SERVICE_TTL_MS })
  return target
}

export async function detectIntegrations(input: BuildKubeClientInput): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: Integrations }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  try {
    const versions = await groupVersions(input, built.makeApiClient(ApisApi))
    // A credential that may not list Services still sees the other integrations.
    const core = built.makeApiClient(CoreV1Api)
    const istioServed = versions.has(INTEGRATION_GROUPS.istio)
    const [opencost, hubble, istio] = await Promise.all([
      findOpenCost(input, core).then(t => t !== null, () => false),
      findHubbleRelay(input, core).then(r => r !== null, () => false),
      // Istio's traffic is read from Prometheus: without one, the mesh has nothing to show.
      istioServed ? findPrometheus(input, core).then(t => t !== null, () => false) : Promise.resolve(false),
    ])
    return { ok: true, value: { trivy: versions.has(INTEGRATION_GROUPS.trivy), opencost, hubble, istio, kyverno: versions.has(INTEGRATION_GROUPS.kyverno) } }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

/**
 * What a project member's explorer may know of the integrations: whether
 * Kyverno's policies are served (its Policies view shows the reports of the
 * member's namespaces), from the cached discovery alone. Nothing else is
 * looked for on its behalf.
 */
export async function detectProjectIntegrations(input: BuildKubeClientInput): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: Integrations }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  try {
    const versions = await groupVersions(input, built.makeApiClient(ApisApi))
    return { ok: true, value: { trivy: false, opencost: false, hubble: false, istio: false, kyverno: versions.has(INTEGRATION_GROUPS.kyverno) } }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}
