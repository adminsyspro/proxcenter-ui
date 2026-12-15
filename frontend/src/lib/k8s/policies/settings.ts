// Where a cluster's admission rules are kept, and what applies them: the
// settings, the brick that tells whether ProxCenter's Kyverno runs, the
// exposure setting of project members (rule 4) and the identity of
// ProxCenter's credential, turned into policies written to the cluster.

import { prisma } from '@/lib/db/prisma'
import type { BuildKubeClientInput } from '@/lib/k8s/server/client'
import type { K8sErrorCode } from '@/lib/k8s/server/errors'
import { getMemberExposure } from '@/lib/k8s/projects/exposure'
import { PROTECTED_NAMESPACES } from '@/lib/k8s/namespaces/spec'
import { getBricks } from '@/lib/k8s/infra/repo'
import { RULE_IDS, defaultSettings, desiredPolicies, ruleBlocked, ruleIncomplete, settingsFromStore, type PolicyContext, type PolicySettings, type RuleId } from './catalog'
import { proxcenterIdentity, syncPolicies } from './cluster'
import { KYVERNO_NAMESPACE } from './engine'

export async function getPolicySettings(tenantId: string, clusterId: string): Promise<PolicySettings> {
  const row = await prisma.kubernetesPolicySettings.findUnique({ where: { clusterId } })
  if (!row || row.tenantId !== tenantId) return defaultSettings()
  return settingsFromStore(row.rules, row.failClosed)
}

export async function savePolicySettings(tenantId: string, clusterId: string, s: PolicySettings, by: string | null): Promise<void> {
  const data = { tenantId, rules: s.rules as object, failClosed: s.failClosed, updatedBy: by }
  await prisma.kubernetesPolicySettings.upsert({ where: { clusterId }, create: { clusterId, ...data }, update: data })
}

export async function deletePolicySettings(tenantId: string, clusterId: string): Promise<void> {
  await prisma.kubernetesPolicySettings.deleteMany({ where: { tenantId, clusterId } })
}

/** ProxCenter's Kyverno in the cluster: installed, and how many admission replicas it runs. */
export async function kyvernoBrick(tenantId: string, clusterId: string): Promise<{ installed: boolean; replicas: number }> {
  const row = (await getBricks(tenantId, clusterId)).find(b => b.brick === 'kyverno')
  return { installed: row?.status === 'installed', replicas: Number(row?.options?.replicas ?? 1) }
}

/** The namespaces no rule ever touches. */
export const RULE_SYSTEM_NAMESPACES: readonly string[] = [...new Set(['kube-system', KYVERNO_NAMESPACE, ...PROTECTED_NAMESPACES.filter(n => n !== 'default')])]

export async function policyContext(tenantId: string, clusterId: string, input: BuildKubeClientInput, exposureOverride?: PolicyContext['exposure']): Promise<PolicyContext> {
  const [exposure, proxcenterUser] = await Promise.all([exposureOverride ?? getMemberExposure(tenantId, clusterId), proxcenterIdentity(input)])
  return { exposure, proxcenterUser, systemNamespaces: RULE_SYSTEM_NAMESPACES }
}

export type ApplyRefusal = { code: 'incomplete'; rule: RuleId; missing: string } | { code: 'identity_unknown'; rule: RuleId } | { code: 'fail_closed_needs_replicas' } | { code: 'cluster'; errorCode: K8sErrorCode }

/** Why the settings cannot go to this cluster, before anything is written. */
export function refusalOf(s: PolicySettings, ctx: PolicyContext, replicas: number): ApplyRefusal | null {
  if (s.failClosed && replicas < 3) return { code: 'fail_closed_needs_replicas' }
  for (const id of RULE_IDS) {
    const missing = ruleIncomplete(id, s.rules[id])
    if (missing) return { code: 'incomplete', rule: id, missing }
    if (s.rules[id].enabled && ruleBlocked(id, ctx)) return { code: 'identity_unknown', rule: id }
  }
  return null
}

/**
 * Writes the policies of the settings to the cluster, then keeps the
 * settings: a refused or failed write keeps the ones before.
 */
export async function applyPolicySettings(
  tenantId: string, clusterId: string, input: BuildKubeClientInput, s: PolicySettings, by: string | null, replicas: number,
  exposureOverride?: PolicyContext['exposure'],
): Promise<{ ok: true; applied: RuleId[]; removed: RuleId[] } | { ok: false; refusal: ApplyRefusal }> {
  const ctx = await policyContext(tenantId, clusterId, input, exposureOverride)
  const refusal = refusalOf(s, ctx, replicas)
  if (refusal) return { ok: false, refusal }
  const r = await syncPolicies(input, desiredPolicies(s, ctx))
  if (r.ok === false) return { ok: false, refusal: { code: 'cluster', errorCode: r.errorCode } }
  await savePolicySettings(tenantId, clusterId, s, by)
  return { ok: true, applied: r.value.applied, removed: r.value.removed }
}

/**
 * Rule 4 follows the exposure setting: its policy is written with the
 * setting about to be saved (`exposure`), when ProxCenter's Kyverno runs and
 * the rule is on, before the setting is kept. 'skipped' when there is
 * nothing to do.
 */
export async function resyncExposureRule(tenantId: string, clusterId: string, input: BuildKubeClientInput, exposure?: PolicyContext['exposure']): Promise<'skipped' | 'synced' | 'failed'> {
  const [s, brick] = await Promise.all([getPolicySettings(tenantId, clusterId), kyvernoBrick(tenantId, clusterId)])
  if (!brick.installed || !s.rules['service-exposure'].enabled) return 'skipped'
  const r = await applyPolicySettings(tenantId, clusterId, input, s, null, brick.replicas, exposure)
  return r.ok ? 'synced' : 'failed'
}

/**
 * Writes the kept rules back after an uninstall of Kyverno that failed: its
 * policies went first, the chart stayed. Nothing when no rule is on.
 */
export async function restorePolicies(tenantId: string, clusterId: string, input: BuildKubeClientInput): Promise<'skipped' | 'restored' | 'failed'> {
  const [s, brick] = await Promise.all([getPolicySettings(tenantId, clusterId), kyvernoBrick(tenantId, clusterId)])
  if (!RULE_IDS.some(id => s.rules[id].enabled)) return 'skipped'
  const r = await applyPolicySettings(tenantId, clusterId, input, s, null, brick.replicas)
  return r.ok ? 'restored' : 'failed'
}

/** The exposure rule as the members' setting dialog says it: off, reported, or held by the cluster. */
export async function exposureRuleState(tenantId: string, clusterId: string): Promise<'off' | 'Audit' | 'Enforce'> {
  const [s, brick] = await Promise.all([getPolicySettings(tenantId, clusterId), kyvernoBrick(tenantId, clusterId)])
  const rule = s.rules['service-exposure']
  return brick.installed && rule.enabled ? rule.mode : 'off'
}

/** Rules on in Enforce, for the compliance checks they guard (no cluster call). */
export async function enforcedRules(tenantId: string, clusterId: string): Promise<RuleId[]> {
  const [s, brick] = await Promise.all([getPolicySettings(tenantId, clusterId), kyvernoBrick(tenantId, clusterId)])
  if (!brick.installed) return []
  return RULE_IDS.filter(id => s.rules[id].enabled && s.rules[id].mode === 'Enforce')
}
