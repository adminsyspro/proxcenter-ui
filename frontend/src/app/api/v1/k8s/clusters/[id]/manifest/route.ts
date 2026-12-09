export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { applyManifest, readManifest } from '@/lib/k8s/server/manifest'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

const STATUS_BY_ERROR: Record<string, number> = {
  not_found: 404, forbidden: 403, conflict: 409, auth_failed: 502, unreachable: 502, config: 502,
  invalid_yaml: 400, too_large: 413, too_many: 400, not_an_object: 400, not_one_object: 400, other_object: 400,
}
const failure = (code: string | undefined, message?: string) =>
  NextResponse.json({ error: code ?? 'unreachable', ...(message ? { message } : {}) }, { status: STATUS_BY_ERROR[code ?? ''] ?? 502 })

type Target =
  | { response: Response }
  | { id: string; cluster: NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>; input: ReturnType<typeof credToInput> }

/** k8s.manage on a cluster of the tenant: the guarded client input, or the refusal. */
async function target(ctx: Ctx): Promise<Target> {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, (await ctx.params).id)
  if (denied) return { response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { response: tenant.response as Response }
  const { id } = await ctx.params
  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return { response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return { id, cluster, input: credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential }) }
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
  const r = await readManifest(t.input, kind, namespace, name)
  if (kind === 'secret') {
    await audit({ action: 'read', category: 'k8s', resourceType: 'kubernetesSecret', resourceId: `${t.id}/${namespace ?? ''}/${name}`, resourceName: name, status: r.ok ? 'success' : 'failure', details: { cluster: t.cluster.row.name, namespace, reason: 'edit yaml' } })
  }
  return r.ok && r.value ? NextResponse.json(r.value) : failure(r.errorCode)
}

// Closed to API tokens: the YAML to edit carries the true values (a Secret's), the UI's session only.
export const GET = handleGet

/**
 * Applies YAML: `mode` "edit" replaces the one object `expect` names (refused,
 * 409 in its result, when it changed since it was read), "import" applies each
 * document server-side, `namespace` given to namespaced objects that have none.
 * `dryRun` checks everything and changes nothing, with each object's YAML
 * before and after. Each object written is audited.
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
  const r = await applyManifest(t.input, yaml, { mode, dryRun, namespace: typeof body?.namespace === 'string' && body.namespace ? body.namespace : undefined, expect })
  if (!r.ok || !r.value) return failure(r.errorCode, r.message)
  if (!dryRun) {
    for (const x of r.value.results) {
      await audit({
        action: x.action === 'create' ? 'create' : 'update', category: 'k8s', resourceType: 'kubernetesResource',
        resourceId: `${t.id}/${x.namespace ?? ''}/${x.kind}/${x.name}`, resourceName: x.name,
        status: x.action === 'failed' ? 'failure' : 'success',
        details: { cluster: t.cluster.row.name, mode, apiVersion: x.apiVersion, kind: x.kind, namespace: x.namespace, result: x.action, error: x.error },
      })
    }
  }
  return NextResponse.json(r.value)
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesResource' }, withPublicApiGuard("k8s-cluster-manifest-apply", handlePost))
