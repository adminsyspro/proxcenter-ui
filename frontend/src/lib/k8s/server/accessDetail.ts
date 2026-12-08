// Drawer content of the access kinds (roles, bindings, service accounts) and
// of the policy kinds (quotas, LimitRanges), and of a namespace's quotas.
import type { DetailSection, ResourceDetail } from '../types'
import { quotaRatio } from '../quantity'
import { subjectRef, type AccessSubjectRef } from '../access/subjectKey'
import { tableSection, labelSelectorString } from './detail'
import { limitDefaults } from './accessResources'

const list = (v: unknown) => (Array.isArray(v) ? v.map(String).join(', ') : '')

export function detailRole(obj: any): DetailSection[] {
  const rows = (obj?.rules ?? []).map((r: any) => [
    (r?.apiGroups ?? []).map((g: string) => (g === '' ? 'core' : g)).join(', '),
    list(r?.resources),
    list(r?.resourceNames),
    list(r?.verbs),
    list(r?.nonResourceURLs),
  ])
  const selectors = (obj?.aggregationRule?.clusterRoleSelectors ?? []).map((sel: any) => [labelSelectorString(sel) ?? ''])
  return [
    tableSection('rules', ['apiGroups', 'resources', 'resourceNames', 'verbs', 'nonResourceURLs'], rows),
    tableSection('selectors', ['selector'], selectors),
  ].filter((s): s is DetailSection => s !== null)
}

export function detailServiceAccount(obj: any): DetailSection[] {
  const s = tableSection('pullSecrets', ['name'], (obj?.imagePullSecrets ?? []).map((p: any) => [String(p?.name ?? '')]))
  return s ? [s] : []
}

/** One bar per resource of a quota, most used first; `prefix` names the quota in a namespace's drawer. */
export function quotaBars(q: any, prefix = ''): NonNullable<DetailSection['bars']> {
  const hard: Record<string, string> = q?.status?.hard ?? {}
  const used: Record<string, string> = q?.status?.used ?? {}
  const quota = String(q?.metadata?.name ?? '')
  const bars = Object.keys(hard).map(name => ({
    resource: name,
    ...(quota ? { quota } : {}),
    label: prefix ? `${prefix}: ${name}` : name,
    used: used[name] ?? '0',
    hard: hard[name],
    ratio: quotaRatio(used[name] ?? '0', hard[name]),
  }))
  return bars.sort((a, b) => (b.ratio ?? -1) - (a.ratio ?? -1) || a.label.localeCompare(b.label))
}

export function detailResourceQuota(obj: any): DetailSection[] {
  const bars = quotaBars(obj)
  return bars.length ? [{ title: 'quota', bars }] : []
}

const LIMIT_FIELDS = ['default', 'defaultRequest', 'min', 'max', 'maxLimitRequestRatio'] as const

/** One row per type and resource of a LimitRange. */
export function limitRows(obj: any): string[][] {
  const rows: string[][] = []
  for (const l of obj?.spec?.limits ?? []) {
    const field = (f: (typeof LIMIT_FIELDS)[number]): Record<string, string> => (f === 'default' ? limitDefaults(l) : l?.[f] ?? {})
    const resources = new Set<string>()
    for (const f of LIMIT_FIELDS) for (const r of Object.keys(field(f))) resources.add(r)
    for (const r of resources) rows.push([String(l?.type ?? ''), r, ...LIMIT_FIELDS.map(f => String(field(f)[r] ?? ''))])
  }
  return rows
}

export const LIMIT_COLUMNS = ['type', 'resource', ...LIMIT_FIELDS]

export function detailLimitRange(obj: any): DetailSection[] {
  const s = tableSection('limits', LIMIT_COLUMNS, limitRows(obj))
  return s ? [s] : []
}

/** The role a binding grants and the subjects it names; a service account is its own subject. */
export function accessLinks(kind: string, obj: any, detail: ResourceDetail): void {
  const ns: string | undefined = obj?.metadata?.namespace ?? undefined
  if (kind === 'rolebinding' || kind === 'clusterrolebinding') {
    const ref = obj?.roleRef
    if (ref?.name) detail.roleRef = { kind: ref.kind === 'Role' ? 'Role' : 'ClusterRole', name: String(ref.name), ...(ref.kind === 'Role' && ns ? { namespace: ns } : {}) }
    detail.subjects = (obj?.subjects ?? []).map((s: any) => subjectRef(s, ns)).filter((s: AccessSubjectRef | null): s is AccessSubjectRef => s !== null)
  } else if (kind === 'serviceaccount') {
    const ref = subjectRef({ kind: 'ServiceAccount', name: obj?.metadata?.name, namespace: ns })
    if (ref) detail.subjects = [ref]
  }
}
