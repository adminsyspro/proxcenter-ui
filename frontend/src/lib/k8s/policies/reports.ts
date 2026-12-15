// Kyverno's reports controller writes one PolicyReport per resource a policy
// matched (wgpolicyk8s.io/v1alpha2), in the resource's namespace, and a
// ClusterPolicyReport for cluster-scoped ones: the resource (`scope`) and one
// result per policy rule. Only what did not pass is a violation. Pure.

import { byCodeUnit } from '@/lib/codeUnitOrder'
import { ruleOfPolicy, type RuleId } from './catalog'

export const REPORT_GROUP = 'wgpolicyk8s.io'
export const REPORT_VERSION = 'v1alpha2'

export type ViolationResult = 'fail' | 'warn' | 'error'
const COUNTED = new Set<string>(['fail', 'warn', 'error'])

export interface Violation {
  policy: string
  /** ProxCenter's rule, for a policy it wrote. */
  rule: RuleId | null
  result: ViolationResult
  message: string
  namespace: string
  kind: string
  name: string
  apiVersion: string
  /** When the result was produced (ISO). */
  at?: string
}

type Obj = Record<string, any>
const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** The resource a report is about: its `scope`, else the first resource a result names. */
function subjectOf(report: Obj): Obj | null {
  if (report?.scope && typeof report.scope === 'object') return report.scope
  const first = (Array.isArray(report?.results) ? report.results : []).find((r: Obj) => Array.isArray(r?.resources) && r.resources.length)
  return first ? first.resources[0] : null
}

function timeOf(ts: unknown): string | undefined {
  const s = (ts as { seconds?: unknown } | null)?.seconds
  const n = typeof s === 'string' ? Number(s) : s
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : undefined
}

/** Every result of the reports that did not pass, one row per resource and policy rule. */
export function violationsOf(reports: Obj[]): Violation[] {
  const out: Violation[] = []
  for (const report of reports) {
    const subject = subjectOf(report)
    if (!subject) continue
    const namespace = str(subject.namespace) || str(report?.metadata?.namespace)
    for (const r of Array.isArray(report?.results) ? report.results : []) {
      if (!COUNTED.has(str(r?.result))) continue
      const policy = str(r?.policy)
      const at = timeOf(r?.timestamp)
      out.push({
        policy,
        rule: ruleOfPolicy(policy),
        result: r.result as ViolationResult,
        message: str(r?.message).slice(0, 1000),
        namespace,
        kind: str(subject.kind),
        name: str(subject.name),
        apiVersion: str(subject.apiVersion),
        ...(at ? { at } : {}),
      })
    }
  }
  return out.sort((a, b) => byCodeUnit(a.policy, b.policy) || byCodeUnit(a.namespace, b.namespace) || byCodeUnit(a.kind, b.kind) || byCodeUnit(a.name, b.name))
}

export type GroupBy = 'policy' | 'namespace'

export interface ViolationGroup {
  key: string
  /** Distinct resources in violation. */
  resources: number
  count: number
}

const resourceKey = (v: Violation) => `${v.namespace}/${v.kind}/${v.name}`

/** The violations by policy or by namespace: how many results and resources each, most first. */
export function groupViolations(violations: Violation[], by: GroupBy): ViolationGroup[] {
  const groups = new Map<string, { count: number; resources: Set<string> }>()
  for (const v of violations) {
    const key = by === 'policy' ? v.policy : v.namespace
    const g = groups.get(key) ?? { count: 0, resources: new Set<string>() }
    g.count++
    g.resources.add(resourceKey(v))
    groups.set(key, g)
  }
  return [...groups.entries()]
    .map(([key, g]) => ({ key, count: g.count, resources: g.resources.size }))
    .sort((a, b) => b.resources - a.resources || byCodeUnit(a.key, b.key))
}

/** Resources in violation of each of ProxCenter's rules. */
export function countsByRule(violations: Violation[]): Partial<Record<RuleId, number>> {
  const sets = new Map<RuleId, Set<string>>()
  for (const v of violations) {
    if (!v.rule) continue
    const s = sets.get(v.rule) ?? new Set<string>()
    s.add(resourceKey(v))
    sets.set(v.rule, s)
  }
  return Object.fromEntries([...sets].map(([k, s]) => [k, s.size]))
}

/** The results of one resource, for its drawer. */
export function violationsOfResource(violations: Violation[], r: { namespace: string; kind: string; name: string }): Violation[] {
  return violations.filter(v => v.namespace === r.namespace && v.kind === r.kind && v.name === r.name)
}
