import type { NamespaceContents } from '@/lib/k8s/namespaces/spec'

export type ContentKey = 'pods' | 'deployments' | 'statefulsets' | 'daemonsets' | 'services' | 'volumes'

/** The explorer view each count opens, filtered on the namespace. */
export const VIEW_OF: Record<ContentKey, string> = {
  pods: 'pod', deployments: 'deployment', statefulsets: 'statefulset', daemonsets: 'daemonset', services: 'service', volumes: 'pvc',
}

/** The non-zero counts of a namespace, in a fixed order. */
export function contentParts(c: NamespaceContents): { key: ContentKey; count: number }[] {
  return (Object.keys(VIEW_OF) as ContentKey[]).map(key => ({ key, count: c[key] })).filter(p => p.count > 0)
}
