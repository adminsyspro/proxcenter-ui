// What the explorer can show beyond Kubernetes itself. Components with custom
// resources are found from the API groups the cluster serves (one cached
// discovery call, see ./discovery); OpenCost has none and is found by its
// Service label (one list, cached as long). An integration appears only when
// its component is installed.

import { ApisApi, CoreV1Api } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { groupVersions } from './discovery'
import type { ProxyTarget } from './serviceProxy'

/** The API group each integration's custom resources live in. */
export const INTEGRATION_GROUPS = {
  trivy: 'aquasecurity.github.io',
} as const

export const OPENCOST_SELECTOR = 'app.kubernetes.io/name=opencost'
const OPENCOST_API_PORT = 9003
const SERVICE_TTL_MS = 5 * 60_000
const PER_CALL_TIMEOUT_MS = 10_000

export interface Integrations { trivy: boolean; opencost: boolean }

const services = new Map<string, { target: ProxyTarget | null; expiresAt: number }>()

export function clearIntegrationCache(): void {
  services.clear()
}

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    p.then(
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

/** Where the cluster's OpenCost API answers, or null when it has none. Throws the API error. */
export async function findOpenCost(input: BuildKubeClientInput, core: CoreV1Api): Promise<ProxyTarget | null> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = services.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.target
  const list: any = await withDeadline(core.listServiceForAllNamespaces({ labelSelector: OPENCOST_SELECTOR, limit: 10 }))
  const target = (Array.isArray(list?.items) ? list.items : []).map(openCostTarget).find((t: ProxyTarget | null) => t !== null) ?? null
  services.set(key, { target, expiresAt: Date.now() + SERVICE_TTL_MS })
  return target
}

export async function detectIntegrations(input: BuildKubeClientInput): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: Integrations }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  try {
    const versions = await groupVersions(input, built.makeApiClient(ApisApi))
    // A credential that may not list Services still sees the other integrations.
    const opencost = await findOpenCost(input, built.makeApiClient(CoreV1Api)).then(t => t !== null, () => false)
    return { ok: true, value: { trivy: versions.has(INTEGRATION_GROUPS.trivy), opencost } }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}
