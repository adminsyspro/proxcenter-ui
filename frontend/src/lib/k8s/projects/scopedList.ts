// Reading a cluster as a project member sees it: the namespaces of its
// projects only. A list over "every namespace" becomes one list per namespace
// of the scope (never a cluster-wide list filtered afterwards: a capped list
// would drop the project's objects past the cap).

import type { KubernetesNamespaceScope } from '@/lib/rbac'
import { byCodeUnit } from '@/lib/codeUnitOrder'

/** At most this many namespace lists run at once. */
const CONCURRENCY = 4

export type NamespaceTarget =
  | { all: true; namespaces?: undefined; denied?: undefined }
  | { all?: undefined; namespaces: string[]; denied?: undefined }
  | { all?: undefined; namespaces?: undefined; denied: true }

/**
 * Where to read for a request on `requested` (one namespace, or every one when
 * undefined): anywhere for a whole-cluster scope; else that namespace when it
 * is in the scope (`denied` when not), or each namespace of the scope.
 */
export function namespaceTarget(scope: KubernetesNamespaceScope, requested: string | undefined): NamespaceTarget {
  if (scope.all) return { all: true }
  if (requested) return scope.namespaces.has(requested) ? { namespaces: [requested] } : { denied: true }
  return { namespaces: [...scope.namespaces].sort(byCodeUnit) }
}

/** `fn` over each namespace, a few at a time, results in the namespaces' order. */
export async function perNamespace<R>(namespaces: string[], fn: (namespace: string) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(namespaces.length)
  let next = 0
  const worker = async () => {
    while (next < namespaces.length) {
      const i = next++
      out[i] = await fn(namespaces[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, namespaces.length) }, worker))
  return out
}

type ListResult<T> = { ok: boolean; error?: string; errorCode?: string; value?: { items: T[]; truncated: boolean } }

/**
 * A list over the namespaces of a target, merged: the first failure fails the
 * whole (a partial list would read as complete), items kept only in the scope
 * (a cluster-scoped custom resource listed "in" a namespace has none).
 */
export async function listAcross<T extends { namespace?: string }>(
  scope: KubernetesNamespaceScope,
  namespaces: string[],
  list: (namespace: string) => Promise<ListResult<T>>,
): Promise<ListResult<T>> {
  const results = await perNamespace(namespaces, list)
  const failed = results.find(r => !r.ok)
  if (failed) return failed
  const items = results.flatMap(r => r.value?.items ?? []).filter(i => scope.all || (!!i.namespace && scope.namespaces.has(i.namespace)))
  return { ok: true, value: { items, truncated: results.some(r => r.value?.truncated) } }
}
