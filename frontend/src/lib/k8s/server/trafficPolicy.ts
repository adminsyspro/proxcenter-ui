// The ingress policy ProxCenter suggests for a workload, and applying it. The
// suggestion is always computed here, from the traffic graph of the
// workload's namespace (Hubble's latest flows, Istio's last 24 hours), never
// taken from the browser: applying writes what the server derived. A policy
// of the same name that ProxCenter did not create is never overwritten, nor
// removed.

import { AppsV1Api, NetworkingV1Api } from '@kubernetes/client-node'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { clearTrafficCache, getTraffic, type TrafficErrorCode } from './traffic'
import { clearPolicyCache, getWorkloads } from './networkPolicies'
import { MANAGED_BY, POLICY_LABEL, suggestPolicy, type PolicySuggestion, type Selector, type SuggestError } from '../traffic/suggest'

const PER_CALL_TIMEOUT_MS = 15_000
/** Istio's longest window: a source that called once in a day is still allowed. */
const SUGGESTION_WINDOW = '24h'

export type PolicyErrorCode = TrafficErrorCode | SuggestError | 'foreign_policy'

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/** The suggested ingress policy of `namespace/workload`, without the sources in `exclude`. */
export async function getPolicySuggestion(input: BuildKubeClientInput, namespace: string, workload: string, exclude: ReadonlySet<string> = new Set()): Promise<{ ok: boolean; errorCode?: PolicyErrorCode; value?: PolicySuggestion }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const [traffic, workloads] = await Promise.all([
    getTraffic(input, namespace, SUGGESTION_WINDOW),
    getWorkloads(input, built.makeApiClient(AppsV1Api)),
  ])
  if (!traffic.ok || !traffic.value) return { ok: false, errorCode: traffic.errorCode }
  if (!workloads) return { ok: false, errorCode: 'forbidden' }
  const selectors = new Map<string, Selector>()
  for (const [k, w] of workloads) if (w.selector) selectors.set(k, w.selector)
  const r = suggestPolicy(traffic.value, namespace, workload, selectors, exclude)
  return r.ok ? { ok: true, value: r.value } : { ok: false, errorCode: r.error }
}

/**
 * The policy as @kubernetes/client-node serializes it: its model names an ingress rule's peers `_from` (`from`
 * is reserved) and silently drops a plain `from`, which would leave rules open to every source.
 */
export function toClientBody(policy: Record<string, any>): Record<string, any> {
  const ingress = Array.isArray(policy?.spec?.ingress) ? policy.spec.ingress : []
  return {
    ...policy,
    spec: {
      ...policy.spec,
      ingress: ingress.map(({ from, ...rule }: Record<string, any>) => (from === undefined ? rule : { ...rule, _from: from })),
    },
  }
}

/** The policies changed: the next read of the traffic shows the new coverage at once. */
function forget(): void {
  clearPolicyCache()
  clearTrafficCache()
}

/** Writes the suggestion: created, or replacing the one ProxCenter wrote before. */
export async function applyPolicySuggestion(input: BuildKubeClientInput, s: PolicySuggestion): Promise<{ ok: boolean; errorCode?: PolicyErrorCode; value?: { name: string; replaced: boolean } }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const api = built.makeApiClient(NetworkingV1Api)
  const body = toClientBody(s.policy)
  try {
    await withDeadline(api.createNamespacedNetworkPolicy({ namespace: s.namespace, body }))
    forget()
    return { ok: true, value: { name: s.name, replaced: false } }
  } catch (e) {
    if (classifyK8sError(e) !== 'conflict') return { ok: false, errorCode: classifyK8sError(e) }
  }
  try {
    const existing: any = await withDeadline(api.readNamespacedNetworkPolicy({ name: s.name, namespace: s.namespace }))
    if (existing?.metadata?.labels?.[POLICY_LABEL] !== MANAGED_BY) return { ok: false, errorCode: 'foreign_policy' }
    const replacement = { ...body, metadata: { ...body.metadata, resourceVersion: existing.metadata.resourceVersion } }
    await withDeadline(api.replaceNamespacedNetworkPolicy({ name: s.name, namespace: s.namespace, body: replacement }))
    forget()
    return { ok: true, value: { name: s.name, replaced: true } }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}

/**
 * Removes a NetworkPolicy ProxCenter wrote: read first, deleted only when its label says it is ours, and only that
 * very object (a policy recreated under the same name in between is left alone).
 */
export async function removeManagedPolicy(input: BuildKubeClientInput, namespace: string, name: string): Promise<{ ok: boolean; errorCode?: PolicyErrorCode }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  const api = built.makeApiClient(NetworkingV1Api)
  try {
    const existing: any = await withDeadline(api.readNamespacedNetworkPolicy({ name, namespace }))
    if (existing?.metadata?.labels?.[POLICY_LABEL] !== MANAGED_BY) return { ok: false, errorCode: 'foreign_policy' }
    const preconditions = { uid: existing.metadata.uid, resourceVersion: existing.metadata.resourceVersion }
    await withDeadline(api.deleteNamespacedNetworkPolicy({ name, namespace, body: { preconditions } }))
    forget()
    return { ok: true }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}
