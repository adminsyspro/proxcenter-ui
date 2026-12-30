// /api/v1/k8s/clusters/[id]/policies
// The cluster's admission rules: GET (k8s.view on the whole cluster) reads
// whose Kyverno runs, the rules ProxCenter writes with their settings and
// state, the policies written by others, and the resources in violation of
// each rule (the policy reports, read only here and kept a minute). PUT
// (k8s.manage on the whole cluster, audited) writes the rules: the policies
// go to the cluster first, the settings are kept once they are there.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { getPrincipal } from '@/lib/auth/principal'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { getBricks } from '@/lib/k8s/infra/repo'
import { RULE_IDS, parseSettings, type PolicySettings } from '@/lib/k8s/policies/catalog'
import { listPolicies, readViolations } from '@/lib/k8s/policies/cluster'
import { countsByRule } from '@/lib/k8s/policies/reports'
import { applyPolicySettings, getPolicySettings, kyvernoBrick } from '@/lib/k8s/policies/settings'
import { getMemberExposure } from '@/lib/k8s/projects/exposure'

type Ctx = { params: Promise<{ id: string }> }

const NO_STORE = { 'Cache-Control': 'no-store' }

async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const [row, canManage] = await Promise.all([
    getBricks(access.tenantId, id).then(rows => rows.find(b => b.brick === 'kyverno') ?? null),
    requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id).then(d => d === null),
  ])
  const listed = await listPolicies(access.input)
  if (!listed.ok && listed.errorCode !== 'not_found') return readFailure(listed.errorCode)
  const served = listed.ok
  let presence: 'absent' | 'proxcenter' | 'foreign' = 'absent'
  if (served) presence = row?.status === 'installed' ? 'proxcenter' : 'foreign'
  const [settings, exposure, reports] = await Promise.all([
    getPolicySettings(access.tenantId, id),
    getMemberExposure(access.tenantId, id),
    served ? readViolations(access.input, { all: true }) : Promise.resolve(null),
  ])
  const violations = reports?.ok ? reports.value : null
  return NextResponse.json({
    presence,
    brick: row ? { status: row.status, version: row.version ?? null, replicas: Number(row.options?.replicas ?? 1), mirror: row.options?.mirror ?? null } : null,
    settings,
    exposure,
    policies: listed.ok ? listed.value : { ours: {}, external: [], truncated: false },
    counts: violations ? countsByRule(violations.violations) : {},
    violationCount: violations?.violations.length ?? 0,
    reportsError: reports && !reports.ok ? reports.errorCode : null,
    canManage: canManage && presence === 'proxcenter',
  }, { headers: NO_STORE })
}

const REFUSAL_STATUS: Record<string, number> = { incomplete: 400, identity_unknown: 409, fail_closed_needs_replicas: 409, cluster: 502 }

/** Writes the rules to the cluster, then keeps them. Only on ProxCenter's own Kyverno. */
async function handlePut(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const settings: PolicySettings | null = parseSettings(await req.json().catch(() => null))
  if (!settings) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const brick = await kyvernoBrick(access.tenantId, id)
  if (!brick.installed) return NextResponse.json({ error: 'kyverno_not_installed' }, { status: 409 })
  const p = await getPrincipal()
  const by = p.ok ? (p.principal?.userId ?? null) : null
  const before = await getPolicySettings(access.tenantId, id)
  const r = await applyPolicySettings(access.tenantId, id, access.input, settings, by, brick.replicas)
  const changed = RULE_IDS.filter(rid => JSON.stringify(before.rules[rid]) !== JSON.stringify(settings.rules[rid]))
  const auditBase = { action: 'update' as const, category: 'k8s' as const, resourceType: 'kubernetesPolicies', resourceId: id, resourceName: access.clusterName }
  if (r.ok === false) {
    await audit({ ...auditBase, status: 'failure', details: { error: r.refusal.code, ...('rule' in r.refusal ? { rule: r.refusal.rule } : {}), changed } })
    const { code, ...rest } = r.refusal
    return NextResponse.json({ error: code, ...rest }, { status: REFUSAL_STATUS[code] ?? 502 })
  }
  await audit({
    ...auditBase, status: 'success',
    details: { changed, rules: Object.fromEntries(changed.map(rid => [rid, settings.rules[rid]])), failClosed: settings.failClosed, applied: r.applied, removed: r.removed },
  })
  return NextResponse.json({ applied: r.applied, removed: r.removed })
}

export const GET = handleGet
export const PUT = withAudit({ category: 'k8s', resourceType: 'kubernetesPolicies', resourceParam: 'id' }, handlePut)
