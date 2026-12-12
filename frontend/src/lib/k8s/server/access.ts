// The snapshot behind "who can do what": five lists read page by page, kept a
// minute per cluster credential, one read at a time per credential (a deep link
// asks for the list and a subject at once). A refused list is named, never invented.
import { CoreV1Api, RbacAuthorizationV1Api } from '@kubernetes/client-node'
import type { AccessSnapshot } from '../access/model'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { listAll, PAGE_SIZE } from './listAll'

const TTL_MS = 60_000
/** A refresh rereads, but not more often than this. */
export const REFRESH_FLOOR_MS = 10_000
const MAX_ENTRIES = 50

type Result = AccessSnapshot | { errorCode: K8sErrorCode }
type Store = { entries: Map<string, { at: number; value: AccessSnapshot }>; inFlight: Map<string, Promise<Result>> }
// On globalThis: Next dev may load this module twice, and both must share the cache.
const g = globalThis as typeof globalThis & { __pxcK8sAccess?: Store }
const store: Store = (g.__pxcK8sAccess ??= { entries: new Map(), inFlight: new Map() })

export function clearAccessCache(): void {
  store.entries.clear()
  store.inFlight.clear()
}

type ListName = 'clusterroles' | 'clusterrolebindings' | 'roles' | 'rolebindings' | 'serviceaccounts'

/** What the computation reads of an object; the rest (managedFields, annotations...) is not kept. */
function slim(o: any): any {
  const meta = { name: o?.metadata?.name, ...(o?.metadata?.namespace ? { namespace: o.metadata.namespace } : {}) }
  return {
    metadata: meta,
    ...(o?.rules ? { rules: o.rules } : {}),
    ...(o?.roleRef ? { roleRef: o.roleRef } : {}),
    ...(o?.subjects ? { subjects: o.subjects } : {}),
  }
}

async function read(key: string, input: BuildKubeClientInput, now: number): Promise<Result> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { errorCode: 'config' }
  const rbac = built.makeApiClient(RbacAuthorizationV1Api)
  const core = built.makeApiClient(CoreV1Api)
  const page = (cont?: string) => ({ limit: PAGE_SIZE, ...(cont ? { _continue: cont } : {}) })
  const readers: Record<ListName, (cont?: string) => Promise<any>> = {
    clusterroles: c => rbac.listClusterRole(page(c)),
    clusterrolebindings: c => rbac.listClusterRoleBinding(page(c)),
    roles: c => rbac.listRoleForAllNamespaces(page(c)),
    rolebindings: c => rbac.listRoleBindingForAllNamespaces(page(c)),
    serviceaccounts: c => core.listServiceAccountForAllNamespaces(page(c)),
  }
  const names = Object.keys(readers) as ListName[]
  const results = await Promise.allSettled(names.map(n => listAll(readers[n])))
  if (results.every(r => r.status === 'rejected')) {
    return { errorCode: classifyK8sError((results[0] as PromiseRejectedResult).reason) }
  }
  const items = (n: ListName) => {
    const r = results[names.indexOf(n)]
    return r.status === 'fulfilled' ? r.value.items.map(slim) : []
  }
  const rejected = (code: 'forbidden' | 'other') => names.filter((_, i) => {
    const r = results[i]
    if (r.status !== 'rejected') return false
    return (classifyK8sError(r.reason) === 'forbidden') === (code === 'forbidden')
  })
  const value: AccessSnapshot = {
    clusterRoles: items('clusterroles'),
    clusterRoleBindings: items('clusterrolebindings'),
    roles: items('roles'),
    roleBindings: items('rolebindings'),
    serviceAccounts: items('serviceaccounts'),
    truncated: names.filter((_, i) => results[i].status === 'fulfilled' && (results[i] as PromiseFulfilledResult<{ truncated: boolean }>).value.truncated),
    refused: rejected('forbidden'),
    failed: rejected('other'),
  }
  if (store.entries.size >= MAX_ENTRIES) store.entries.delete(store.entries.keys().next().value as string)
  store.entries.set(key, { at: now, value })
  return value
}

/** The snapshot of a cluster: cached a minute; `refresh` rereads an entry older than REFRESH_FLOOR_MS. */
export async function getAccessSnapshot(input: BuildKubeClientInput, now = Date.now(), refresh = false): Promise<Result> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = store.entries.get(key)
  const age = hit ? now - hit.at : Infinity
  if (hit && age < TTL_MS && (!refresh || age < REFRESH_FLOOR_MS)) return hit.value
  const running = store.inFlight.get(key)
  if (running !== undefined) return running
  const p = read(key, input, now).finally(() => store.inFlight.delete(key))
  store.inFlight.set(key, p)
  return p
}
