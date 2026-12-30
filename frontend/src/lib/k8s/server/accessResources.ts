// List rows of the access kinds (ServiceAccounts, Roles, ClusterRoles, their
// bindings) and of the policy kinds (ResourceQuotas, LimitRanges).
import { CoreV1Api, RbacAuthorizationV1Api } from '@kubernetes/client-node'
import type { ResourceListItem } from '../types'
import { quotaRatio } from '../quantity'
import { base, LISTED } from './listItemBase'
import { subjectRef } from '../access/subjectKey'

type Make = <T>(cls: new (...a: any[]) => T) => T

const isWildcardRule = (r: any) => (r?.verbs ?? []).includes('*') || (r?.resources ?? []).includes('*')

export function projectRole(r: any, kind: 'role' | 'clusterrole' = 'role'): ResourceListItem {
  const it = base(kind, r)
  const rules: any[] = r?.rules ?? []
  it.summary['rules'] = String(rules.length)
  it.summary['wildcard'] = rules.some(isWildcardRule) ? 'yes' : ''
  it.summary['aggregated'] = r?.aggregationRule ? 'yes' : ''
  return it
}

const subjectLabel = (s: any, bindingNamespace?: string) => {
  const ref = subjectRef(s, bindingNamespace)
  if (!ref) return String(s?.name ?? '')
  return ref.kind === 'ServiceAccount' ? `${ref.namespace}/${ref.name}` : ref.name
}

/** The defaults of a LimitRange item: the client stores `default` as `_default` (a reserved word). */
export const limitDefaults = (item: any): Record<string, string> => item?._default ?? item?.default ?? {}

export function projectBinding(b: any, kind: 'rolebinding' | 'clusterrolebinding' = 'rolebinding'): ResourceListItem {
  const it = base(kind, b)
  it.summary['role'] = b?.roleRef ? `${b.roleRef.kind}/${b.roleRef.name}` : ''
  const subjects: any[] = b?.subjects ?? []
  const shown = subjects.slice(0, 2).map(s => subjectLabel(s, b?.metadata?.namespace)).join(', ')
  it.summary['subjects'] = subjects.length > 2 ? `${shown} +${subjects.length - 2}` : shown
  return it
}

export function projectServiceAccount(sa: any): ResourceListItem {
  const it = base('serviceaccount', sa)
  it.summary['automount'] = sa?.automountServiceAccountToken === false ? 'no' : 'yes'
  return it
}

export function projectResourceQuota(q: any): ResourceListItem {
  const it = base('resourcequota', q)
  const hard: Record<string, string> = q?.status?.hard ?? {}
  const used: Record<string, string> = q?.status?.used ?? {}
  let top = ''
  let topRatio = -1
  for (const name of Object.keys(hard).sort((a, b) => a.localeCompare(b))) {
    const ratio = quotaRatio(used[name] ?? '0', hard[name])
    if (ratio !== null && ratio > topRatio) {
      topRatio = ratio
      top = `${name} ${used[name] ?? '0'}/${hard[name]}`
    }
  }
  it.summary['top'] = top
  it.summary['topRatio'] = topRatio >= 0 ? String(Math.round(topRatio * 100)) : ''
  return it
}

export function projectLimitRange(l: any): ResourceListItem {
  const it = base('limitrange', l)
  const limits: any[] = l?.spec?.limits ?? []
  it.summary['types'] = limits.map(x => String(x?.type ?? '')).filter(Boolean).join(', ')
  const container = limits.find(x => x?.type === 'Container')
  it.summary['defaultCpu'] = limitDefaults(container)['cpu'] ?? ''
  it.summary['defaultMemory'] = limitDefaults(container)['memory'] ?? ''
  return it
}

type Entry = { scope: 'cluster' | 'namespaced'; fetch: (make: Make, ns?: string) => Promise<any[]>; project: (o: any) => ResourceListItem }

/** The list readers of these kinds, merged into the explorer's KIND_TABLE. */
export const ACCESS_KIND_TABLE: Record<'serviceaccount' | 'role' | 'clusterrole' | 'rolebinding' | 'clusterrolebinding' | 'resourcequota' | 'limitrange', Entry> = {
  serviceaccount: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      return (ns ? api.listNamespacedServiceAccount({ namespace: ns, ...LISTED }) : api.listServiceAccountForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: projectServiceAccount,
  },
  role: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(RbacAuthorizationV1Api)
      return (ns ? api.listNamespacedRole({ namespace: ns, ...LISTED }) : api.listRoleForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: o => projectRole(o, 'role'),
  },
  clusterrole: {
    scope: 'cluster',
    fetch: make => make(RbacAuthorizationV1Api).listClusterRole(LISTED).then(r => r.items),
    project: o => projectRole(o, 'clusterrole'),
  },
  rolebinding: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(RbacAuthorizationV1Api)
      return (ns ? api.listNamespacedRoleBinding({ namespace: ns, ...LISTED }) : api.listRoleBindingForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: o => projectBinding(o, 'rolebinding'),
  },
  clusterrolebinding: {
    scope: 'cluster',
    fetch: make => make(RbacAuthorizationV1Api).listClusterRoleBinding(LISTED).then(r => r.items),
    project: o => projectBinding(o, 'clusterrolebinding'),
  },
  resourcequota: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      return (ns ? api.listNamespacedResourceQuota({ namespace: ns, ...LISTED }) : api.listResourceQuotaForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: projectResourceQuota,
  },
  limitrange: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      return (ns ? api.listNamespacedLimitRange({ namespace: ns, ...LISTED }) : api.listLimitRangeForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: projectLimitRange,
  },
}
