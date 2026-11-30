// The cluster's network policies, for the traffic view to tell which flows a
// rule covers: Kubernetes NetworkPolicies, and Cilium's own when the cluster
// serves cilium.io. Three lists at most, kept a minute per cluster (policies
// change rarely, the traffic graph is read every 15 s). Null when a list
// cannot be read: the view then says the coverage is unknown rather than
// calling flows unprotected.

import { ApisApi, CustomObjectsApi, NetworkingV1Api } from '@kubernetes/client-node'
import type { BuildKubeClientInput } from './client'
import { groupVersions } from './discovery'
import { isolatingPolicies, type IsolatingPolicy } from '../traffic/policies'

const CACHE_TTL_MS = 60_000
const CACHE_MAX = 100
const PER_CALL_TIMEOUT_MS = 10_000
/** Policies read per list: far more than a cluster carries (a namespace has a handful). */
export const POLICY_LIST_CAP = 2000
const CILIUM_GROUP = 'cilium.io'

const cache = new Map<string, { policies: IsolatingPolicy[] | null; expiresAt: number }>()

export function clearPolicyCache(): void {
  cache.clear()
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

const items = (list: any): any[] => (Array.isArray(list?.items) ? list.items : [])

interface Clients {
  networking: NetworkingV1Api
  custom: CustomObjectsApi
  apis: ApisApi
}

async function read(input: BuildKubeClientInput, c: Clients): Promise<IsolatingPolicy[]> {
  const versions = await groupVersions(input, c.apis)
  const cilium = versions.get(CILIUM_GROUP)
  const ciliumList = (plural: string) => (cilium
    ? withDeadline(c.custom.listClusterCustomObject({ group: CILIUM_GROUP, version: cilium, plural, limit: POLICY_LIST_CAP })).then(items)
    : Promise.resolve([]))
  const [networkPolicies, ciliumNamespaced, ciliumClusterwide] = await Promise.all([
    withDeadline(c.networking.listNetworkPolicyForAllNamespaces({ limit: POLICY_LIST_CAP })).then(items),
    ciliumList('ciliumnetworkpolicies'),
    ciliumList('ciliumclusterwidenetworkpolicies'),
  ])
  return isolatingPolicies({ networkPolicies, cilium: ciliumNamespaced, ciliumClusterwide })
}

/** The policies isolating pods in the cluster, or null when they could not all be read. */
export async function getIsolatingPolicies(input: BuildKubeClientInput, clients: Clients): Promise<IsolatingPolicy[] | null> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = cache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.policies
  const policies = await read(input, clients).catch(() => null)
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { policies, expiresAt: Date.now() + CACHE_TTL_MS })
  return policies
}
