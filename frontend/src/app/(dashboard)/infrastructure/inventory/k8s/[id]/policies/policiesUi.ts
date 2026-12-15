// What the Policies view shares between its tabs: the icon, the shape of
// what its routes answer, and the pure steps from a rule's mode to the
// settings sent back.

import type { PolicySettings, RuleId, RuleSetting } from '@/lib/k8s/policies/catalog'
import type { Violation } from '@/lib/k8s/policies/reports'

export const POLICIES_ICON = 'ri-shield-keyhole-line'
export const PAGE_SIZES = [25, 50, 100]

export type RuleMode = 'off' | 'Audit' | 'Enforce'

export interface PolicyStatusView { name: string; ready: boolean | null; message?: string; actions: string[] }

export interface PoliciesInfo {
  presence: 'absent' | 'proxcenter' | 'foreign'
  brick: { status: string; version: string | null; replicas: number; mirror: string | null } | null
  settings: PolicySettings
  exposure: { nodePort: boolean; loadBalancer: boolean }
  policies: { ours: Partial<Record<RuleId, PolicyStatusView>>; external: PolicyStatusView[]; truncated: boolean }
  counts: Partial<Record<RuleId, number>>
  violationCount: number
  reportsError: string | null
  canManage: boolean
}

export interface ViolationsInfo { violations: Violation[]; truncated: boolean; readAt: string; scope: 'cluster' | 'projects' }

export const modeOf = (s: RuleSetting): RuleMode => (s.enabled ? s.mode : 'off')

/** The settings with one rule set to a mode; the rule keeps its mode while off. */
export function withMode(settings: PolicySettings, id: RuleId, mode: RuleMode): PolicySettings {
  const rule = settings.rules[id]
  const next: RuleSetting = mode === 'off' ? { ...rule, enabled: false } : { ...rule, enabled: true, mode }
  return { ...settings, rules: { ...settings.rules, [id]: next } }
}

export function withRule(settings: PolicySettings, id: RuleId, rule: RuleSetting): PolicySettings {
  return { ...settings, rules: { ...settings.rules, [id]: rule } }
}

/** The error codes of a save the view words; anything else is generic. */
const SAVE_ERRORS = new Set(['incomplete', 'identity_unknown', 'fail_closed_needs_replicas', 'cluster', 'kyverno_not_installed', 'invalid_request'])
export const saveErrorKey = (code: unknown) => (typeof code === 'string' && SAVE_ERRORS.has(code) ? code : 'generic')

const READ_ERRORS = new Set(['forbidden', 'unreachable', 'auth_failed', 'not_found'])
export const readErrorKey = (code: unknown) => (typeof code === 'string' && READ_ERRORS.has(code) ? code : 'unreachable')

/** A registry of the organization as rule 1 lists it: its host, and its namespace when it has one. */
export function registryEntry(r: { registryHost?: string; namespace?: string | null }): string | null {
  const host = (r.registryHost ?? '').trim().toLowerCase()
  if (!host) return null
  return r.namespace ? `${host}/${r.namespace.trim().toLowerCase()}` : host
}

/** Violations of a group (a policy or a namespace; all when the key is null), and of the namespace the explorer is on. */
export function filterViolations(list: Violation[], group: { by: 'policy' | 'namespace'; key: string } | null, namespace: string, search: string): Violation[] {
  const q = search.trim().toLowerCase()
  return list.filter(v => (!group || (group.by === 'policy' ? v.policy : v.namespace) === group.key)
    && (!namespace || v.namespace === namespace)
    && (!q || [v.name, v.kind, v.message, v.policy].some(x => x.toLowerCase().includes(q))))
}

export const violationKey = (v: Violation) => `${v.policy}|${v.namespace}|${v.kind}|${v.name}|${v.message}`
