export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { namespaceInScope, requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import type { KubernetesNamespaceScope } from '@/lib/rbac'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { applyManifest, readManifest, type MemberApply } from '@/lib/k8s/server/manifest'
import { memberApplyOf } from '@/lib/k8s/projects/memberApply'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { validObjectRef } from '@/lib/k8s/objectRef'

type Ctx = { params: Promise<{ id: string }> }

const STATUS_BY_ERROR: Record<string, number> = {
  not_found: 404, forbidden: 403, conflict: 409, auth_failed: 502, unreachable: 502, config: 502,
  invalid_yaml: 400, too_large: 413, too_many: 400, not_an_object: 400, not_one_object: 400, other_object: 400, out_of_project: 403, pod_security: 403,
  impersonation_off: 403, member_read_only: 403, read_only_namespace: 403, service_type: 403, no_rights: 403, too_many_namespaces: 403, bindings_failed: 502,
}
const failure = (code: string | undefined, message?: string) =>
  NextResponse.json({ error: code ?? 'unreachable', ...(message ? { message } : {}) }, { status: STATUS_BY_ERROR[code ?? ''] ?? 502 })

type Target =
  | { response: Response }
  | { id: string; tenantId: string; cluster: NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>; input: ReturnType<typeof credToInput>; scope: KubernetesNamespaceScope }

/** k8s.manage on a cluster of the tenant, or in a project of it (`scope`): the guarded client input, or the refusal. */
async function target(ctx: Ctx): Promise<Target> {
  const access = await requireK8sNamespaceScope(PERMISSIONS.K8S_MANAGE, (await ctx.params).id)
  if (access.response) return { response: access.response }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { response: tenant.response as Response }
  const { id } = await ctx.params
  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return { response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return { id, tenantId: tenant.tenantId, cluster, input: credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential }), scope: access.scope }
}

/**
 * The YAML of a resource to edit it (`kind`, `namespace`, `name`), as Kubernetes
 * holds it, with its true values: a Secret's read as text. Only with
 * k8s.manage; reading a Secret this way is audited.
 */
async function handleGet(req: Request, ctx: Ctx) {
  const t = await target(ctx)
  if ('response' in t) return t.response
  const sp = new URL(req.url).searchParams
  const kind = sp.get('kind') ?? ''
  const name = sp.get('name') ?? ''
  const namespace = sp.get('namespace') || undefined
  if (!kind || !name) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  if (!validObjectRef(namespace, name)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  // A project member reads the namespaced objects of its projects' namespaces only.
  if (!t.scope.all && (kindByApiKind(kind)?.scope !== 'namespaced' || !namespaceInScope(t.scope, namespace))) {
    return NextResponse.json({ error: 'out_of_project' }, { status: 403 })
  }
  const r = await readManifest(t.input, kind, namespace, name)
  if (kind === 'secret') {
    await audit({ action: 'read', category: 'k8s', resourceType: 'kubernetesSecret', resourceId: `${t.id}/${namespace ?? ''}/${name}`, resourceName: name, status: r.ok ? 'success' : 'failure', details: { cluster: t.cluster.row.name, namespace, reason: 'edit yaml' } })
  }
  return r.ok && r.value ? NextResponse.json(r.value) : failure(r.errorCode)
}

// Closed to API tokens: the YAML to edit carries the true values (a Secret's), the UI's session only.
export const GET = handleGet

/** Where the YAML applied came from, for the audit: the deployment form, or YAML written by hand. */
const sourceOf = (v: unknown): 'form' | 'yaml' => (v === 'form' ? 'form' : 'yaml')

/**
 * Applies YAML: `mode` "edit" replaces the one object `expect` names (refused,
 * 409 in its result, when it changed since it was read), "import" applies each
 * document server-side, `namespace` given to namespaced objects that have none.
 * `dryRun` checks everything and changes nothing, with each object's YAML
 * before and after. Each object written is audited.
 *
 * With k8s.manage on the whole cluster, ProxCenter's credential applies. A
 * project member's apply, dry run included, is made as the member in the
 * cluster (memberApplyOf): refused while the cluster's relay is off
 * (`impersonation_off`) or its role there only reads (`member_read_only`).
 */
async function handlePost(req: Request, ctx: Ctx) {
  const t = await target(ctx)
  if ('response' in t) return t.response
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const yaml = typeof body?.yaml === 'string' ? body.yaml : null
  const mode = body?.mode === 'edit' || body?.mode === 'import' ? body.mode : null
  if (yaml === null || !mode) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const exp = body?.expect as { kind?: unknown; namespace?: unknown; name?: unknown } | undefined
  const expect = exp && typeof exp.kind === 'string' && typeof exp.name === 'string'
    ? { kind: exp.kind, name: exp.name, ...(typeof exp.namespace === 'string' && exp.namespace ? { namespace: exp.namespace } : {}) }
    : undefined
  const dryRun = body?.dryRun !== false
  let member: MemberApply | undefined
  // `=== false`, spelled out: the project compiles without strict null checks, where `!scope.all` does not narrow the union.
  const scope = t.scope
  if (scope.all === false) {
    const who = await memberApplyOf(t.tenantId, t.id, scope)
    if (!who.ok) {
      if (who.code === 'not_a_session') return NextResponse.json({ error: `Permission denied: ${PERMISSIONS.K8S_MANAGE}` }, { status: 403 })
      return failure(who.code)
    }
    member = who.member
  }
  const source = sourceOf(body?.source)
  const r = await applyManifest(t.input, yaml, {
    mode, dryRun, namespace: typeof body?.namespace === 'string' && body.namespace ? body.namespace : undefined, expect,
    ...(member ? { member } : {}),
  })
  if (!r.ok || !r.value) return failure(r.errorCode, r.message)
  if (!dryRun) {
    for (const x of r.value.results) {
      await audit({
        action: x.action === 'create' ? 'create' : 'update', category: 'k8s', resourceType: 'kubernetesResource',
        resourceId: `${t.id}/${x.namespace ?? ''}/${x.kind}/${x.name}`, resourceName: x.name,
        status: x.action === 'failed' ? 'failure' : 'success',
        details: {
          cluster: t.cluster.row.name, mode, source, apiVersion: x.apiVersion, kind: x.kind, namespace: x.namespace, result: x.action, error: x.error,
          ...(member ? { actingAs: member.as.user } : {}),
        },
      })
    }
  }
  return NextResponse.json(r.value)
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesResource' }, withPublicApiGuard("k8s-cluster-manifest-apply", handlePost))
