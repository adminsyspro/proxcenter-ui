// Secrets, HorizontalPodAutoscalers, PodDisruptionBudgets, NetworkPolicies,
// StorageClasses and ReplicaSets in the explorer: list readers, detail readers
// merged into KIND_TABLE and KIND_FETCH (their detail sections are in
// moreKindsDetail.ts). A Secret's values never leave the server here: lists and details
// carry its key names and sizes, the YAML is redacted.

import { AppsV1Api, AutoscalingV2Api, CoreV1Api, NetworkingV1Api, PolicyV1Api, StorageV1Api } from '@kubernetes/client-node'
import type { ResourceListItem } from '../types'
import { base, LISTED } from './listItemBase'

type Make = <T>(cls: new (...a: any[]) => T) => T
type Entry = { scope: 'cluster' | 'namespaced'; fetch: (make: Make, ns?: string) => Promise<any[]>; project: (o: any) => ResourceListItem }
type Reader = (make: Make, ns: string | undefined, name: string) => Promise<any>

export type MoreKind = 'secret' | 'hpa' | 'pdb' | 'networkpolicy' | 'storageclass' | 'replicaset'

/** Helm keeps each release revision in a Secret (up to 1 MB): left out of the list, the Helm view shows them. */
export const SECRET_LIST_FIELD_SELECTOR = 'type!=helm.sh/release.v1'
export const DEFAULT_CLASS_ANNOTATION = 'storageclass.kubernetes.io/is-default-class'

const join = (xs: (string | undefined | null)[]) => xs.filter(Boolean).join(', ')

/** The keys of a Secret with the size of each value, decoded, never the value. */
export function secretKeys(s: any): { key: string; bytes: number }[] {
  const data: Record<string, string> = s?.data ?? {}
  return Object.keys(data).sort((a, b) => a.localeCompare(b)).map(key => ({ key, bytes: Buffer.from(String(data[key] ?? ''), 'base64').length }))
}

function projectSecret(s: any): ResourceListItem {
  const it = base('secret', s)
  it.summary['type'] = s?.type ?? ''
  it.summary['keys'] = String(Object.keys(s?.data ?? {}).length)
  return it
}

/** "cpu 45%/80%", "memory 300Mi/500Mi": each metric, current then target. */
export function hpaMetrics(h: any): string {
  const current: any[] = h?.status?.currentMetrics ?? []
  return (h?.spec?.metrics ?? []).map((m: any, i: number) => {
    if (m?.type !== 'Resource' || !m.resource) return String(m?.type ?? '')
    const target = m.resource.target ?? {}
    const cur = current[i]?.resource?.current ?? {}
    const want = target.averageUtilization !== undefined ? `${target.averageUtilization}%` : String(target.averageValue ?? target.value ?? '')
    const have = target.averageUtilization !== undefined
      ? (cur.averageUtilization !== undefined ? `${cur.averageUtilization}%` : '?')
      : String(cur.averageValue ?? cur.value ?? '?')
    return `${m.resource.name} ${have}/${want}`
  }).join(', ')
}

function projectHpa(h: any): ResourceListItem {
  const it = base('hpa', h)
  const ref = h?.spec?.scaleTargetRef
  it.summary['target'] = ref ? `${ref.kind}/${ref.name}` : ''
  it.summary['minReplicas'] = String(h?.spec?.minReplicas ?? 1)
  it.summary['maxReplicas'] = String(h?.spec?.maxReplicas ?? '')
  it.summary['replicas'] = String(h?.status?.currentReplicas ?? 0)
  it.summary['metrics'] = hpaMetrics(h)
  return it
}

function projectPdb(p: any): ResourceListItem {
  const it = base('pdb', p)
  it.summary['minAvailable'] = p?.spec?.minAvailable !== undefined ? String(p.spec.minAvailable) : ''
  it.summary['maxUnavailable'] = p?.spec?.maxUnavailable !== undefined ? String(p.spec.maxUnavailable) : ''
  it.summary['healthy'] = `${p?.status?.currentHealthy ?? 0}/${p?.status?.desiredHealthy ?? 0}`
  it.summary['disruptionsAllowed'] = String(p?.status?.disruptionsAllowed ?? 0)
  return it
}

/** A label selector as "app=web, tier in (a,b)"; empty selects everything. */
export function selectorText(sel: any): string {
  const labels = Object.entries(sel?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`)
  const exprs = (sel?.matchExpressions ?? []).map((e: any) => `${e.key} ${String(e.operator ?? '').toLowerCase()}${e.values?.length ? ` (${e.values.join(',')})` : ''}`)
  return [...labels, ...exprs].join(', ')
}

function projectNetworkPolicy(n: any): ResourceListItem {
  const it = base('networkpolicy', n)
  it.summary['podSelector'] = selectorText(n?.spec?.podSelector) || '*'
  it.summary['policyTypes'] = (n?.spec?.policyTypes ?? []).join(', ')
  it.summary['ingressRules'] = String((n?.spec?.ingress ?? []).length)
  it.summary['egressRules'] = String((n?.spec?.egress ?? []).length)
  return it
}

function projectStorageClass(c: any): ResourceListItem {
  const it = base('storageclass', c)
  it.summary['provisioner'] = c?.provisioner ?? ''
  it.summary['reclaimPolicy'] = c?.reclaimPolicy ?? 'Delete'
  it.summary['volumeBindingMode'] = c?.volumeBindingMode ?? 'Immediate'
  it.summary['allowVolumeExpansion'] = c?.allowVolumeExpansion ? 'yes' : 'no'
  it.summary['default'] = c?.metadata?.annotations?.[DEFAULT_CLASS_ANNOTATION] === 'true' ? 'yes' : 'no'
  return it
}

function projectReplicaSet(r: any): ResourceListItem {
  const it = base('replicaset', r)
  it.summary['ready'] = `${r?.status?.readyReplicas ?? 0}/${r?.spec?.replicas ?? 0}`
  const owner = (r?.metadata?.ownerReferences ?? []).find((o: any) => o?.controller) ?? (r?.metadata?.ownerReferences ?? [])[0]
  it.summary['owner'] = owner ? `${owner.kind}/${owner.name}` : ''
  it.summary['images'] = join((r?.spec?.template?.spec?.containers ?? []).map((c: any) => c?.image))
  return it
}

/** The list readers of these kinds, merged into the explorer's KIND_TABLE. */
export const MORE_KIND_TABLE: Record<MoreKind, Entry> = {
  secret: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(CoreV1Api)
      const q = { fieldSelector: SECRET_LIST_FIELD_SELECTOR, ...LISTED }
      return (ns ? api.listNamespacedSecret({ namespace: ns, ...q }) : api.listSecretForAllNamespaces(q)).then(r => r.items)
    },
    project: projectSecret,
  },
  hpa: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(AutoscalingV2Api)
      return (ns ? api.listNamespacedHorizontalPodAutoscaler({ namespace: ns, ...LISTED }) : api.listHorizontalPodAutoscalerForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: projectHpa,
  },
  pdb: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(PolicyV1Api)
      return (ns ? api.listNamespacedPodDisruptionBudget({ namespace: ns, ...LISTED }) : api.listPodDisruptionBudgetForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: projectPdb,
  },
  networkpolicy: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(NetworkingV1Api)
      return (ns ? api.listNamespacedNetworkPolicy({ namespace: ns, ...LISTED }) : api.listNetworkPolicyForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: projectNetworkPolicy,
  },
  storageclass: {
    scope: 'cluster',
    fetch: make => make(StorageV1Api).listStorageClass(LISTED).then(r => r.items),
    project: projectStorageClass,
  },
  replicaset: {
    scope: 'namespaced',
    fetch: (make, ns) => {
      const api = make(AppsV1Api)
      return (ns ? api.listNamespacedReplicaSet({ namespace: ns, ...LISTED }) : api.listReplicaSetForAllNamespaces(LISTED)).then(r => r.items)
    },
    project: projectReplicaSet,
  },
}

/** The detail readers of these kinds, merged into KIND_FETCH. */
export const MORE_KIND_FETCH: Record<MoreKind, Reader> = {
  secret: (make, ns, name) => make(CoreV1Api).readNamespacedSecret({ name, namespace: ns! }),
  hpa: (make, ns, name) => make(AutoscalingV2Api).readNamespacedHorizontalPodAutoscaler({ name, namespace: ns! }),
  pdb: (make, ns, name) => make(PolicyV1Api).readNamespacedPodDisruptionBudget({ name, namespace: ns! }),
  networkpolicy: (make, ns, name) => make(NetworkingV1Api).readNamespacedNetworkPolicy({ name, namespace: ns! }),
  storageclass: (make, _ns, name) => make(StorageV1Api).readStorageClass({ name }),
  replicaset: (make, ns, name) => make(AppsV1Api).readNamespacedReplicaSet({ name, namespace: ns! }),
}
