// OpenCost's cost allocation, read from its API through the API server's
// service proxy (no connection of ProxCenter's own into the cluster). An
// allocation query makes OpenCost query Prometheus over the whole window,
// seconds on a large cluster for 30 days, so an answer is kept five minutes
// per cluster, window and aggregation, and a call waits 30 s at most. The
// prices are read from OpenCost's custom pricing ConfigMap when there is one,
// so the page can say what the amounts rest on. When the cluster has its own
// prices in ProxCenter, they are applied to OpenCost's quantities at every
// read (the cache holds OpenCost's answer), so a change shows at once.

import { CoreV1Api } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { findOpenCost } from './integrations'
import { proxyGetJson } from './serviceProxy'
import {
  CUSTOM_PRICING_CONFIGMAP, pricingOf, reportOf,
  type CostAggregate, type CostPricing, type CostReport, type CostWindow, type Reprice,
} from '../costs/model'
import { OPENCOST_DEFAULT_RATES, type Rates } from '../costs/rates'

const ALLOCATION_TIMEOUT_MS = 30_000
const CACHE_TTL_MS = 5 * 60_000
const CACHE_MAX = 200
const PER_CALL_TIMEOUT_MS = 10_000

const answers = new Map<string, { body: Record<string, unknown>; pricing: CostPricing; expiresAt: number }>()

export function clearCostCache(): void {
  answers.clear()
}

/** The prices OpenCost applied, to scale its own costs into ours where it gives no quantity. */
function theirRates(p: CostPricing): Reprice['theirs'] {
  if (p.source !== 'custom') return { ...OPENCOST_DEFAULT_RATES }
  return { cpu: p.cpu ?? 0, ram: p.ram ?? 0, storage: p.storage ?? 0 }
}

function present(body: Record<string, unknown>, opencost: CostPricing, window: CostWindow, aggregate: CostAggregate, rates: Rates | null | undefined): CostReport {
  if (!rates) return reportOf(body, window, aggregate, opencost)
  const ours = { cpu: rates.cpu, ram: rates.ram, storage: rates.storage }
  const pricing: CostPricing = { source: 'proxcenter', currency: rates.currency, ...ours }
  return reportOf(body, window, aggregate, pricing, { ours, theirs: theirRates(opencost) })
}

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/** The custom prices when OpenCost has a pricing ConfigMap; the defaults when it has none or it cannot be read. */
async function pricing(core: CoreV1Api, namespace: string): Promise<CostPricing> {
  try {
    const cm: any = await withDeadline(core.readNamespacedConfigMap({ name: CUSTOM_PRICING_CONFIGMAP, namespace }))
    return pricingOf(cm?.data ?? {})
  } catch {
    return pricingOf(null)
  }
}

/** The cluster's costs over the window, by namespace, controller or node, at ProxCenter's prices when given. 404 without OpenCost. */
export async function getCosts(
  input: BuildKubeClientInput,
  window: CostWindow,
  aggregate: CostAggregate,
  rates?: Rates | null,
): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: CostReport }> {
  const key = `${input.clusterId}:${input.credentialVersion}:${window}:${aggregate}`
  const hit = answers.get(key)
  if (hit && hit.expiresAt > Date.now()) return { ok: true, value: present(hit.body, hit.pricing, window, aggregate, rates) }
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient || !built.kc) return { ok: false, errorCode: 'config' }
  try {
    const core = built.makeApiClient(CoreV1Api)
    const target = await findOpenCost(input, core)
    if (!target) return { ok: false, errorCode: 'not_found' }
    const [body, prices] = await Promise.all([
      proxyGetJson(built.kc, target, 'allocation/compute', { window, aggregate, accumulate: 'true', includeIdle: 'true' }, { timeoutMs: ALLOCATION_TIMEOUT_MS }),
      pricing(core, target.namespace),
    ])
    const answer = { body: body as Record<string, unknown>, pricing: prices, expiresAt: Date.now() + CACHE_TTL_MS }
    if (answers.size >= CACHE_MAX) {
      const oldest = answers.keys().next().value
      if (oldest !== undefined) answers.delete(oldest)
    }
    answers.set(key, answer)
    return { ok: true, value: present(answer.body, prices, window, aggregate, rates) }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}
