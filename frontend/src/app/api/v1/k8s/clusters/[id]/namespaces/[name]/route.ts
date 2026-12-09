export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getBricks } from '@/lib/k8s/infra/repo'
import { BRICK_NAMESPACE, type BrickId } from '@/lib/k8s/infra/bricks'
import { isProtectedNamespace, parseNamespaceSettings, validNamespaceName } from '@/lib/k8s/namespaces/spec'
import { deleteNamespace, readNamespaceState, updateNamespace } from '@/lib/k8s/server/namespaceOps'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string; name: string }> }

const STATUS_BY_ERROR: Record<string, number> = { conflict: 409, forbidden: 403, not_found: 404, auth_failed: 502, unreachable: 502, config: 502 }
const failure = (code: string | undefined) => NextResponse.json({ error: code }, { status: STATUS_BY_ERROR[code ?? ''] ?? 502 })

type Target =
  | { response: Response }
  | { id: string; name: string; tenantId: string; cluster: NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>; input: ReturnType<typeof credToInput> }

async function target(ctx: Ctx, permission: string): Promise<Target> {
  const denied = await requireK8sClusterPermission(permission, (await ctx.params).id)
  if (denied) return { response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { response: tenant.response as Response }
  const { id, name } = await ctx.params
  if (!validNamespaceName(name)) return { response: NextResponse.json({ error: 'invalid_name' }, { status: 400 }) }
  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return { response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  const input = credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential })
  return { id, name, tenantId: tenant.tenantId, cluster, input }
}

/**
 * A namespace as its drawer shows it: editable labels and annotations, Pod
 * Security level, ProxCenter's quota, what it holds, and what manages it
 * (a ProxCenter brick, Helm releases, Argo CD or Flux).
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const t = await target(ctx, PERMISSIONS.K8S_VIEW)
  if ('response' in t) return t.response
  const r = await readNamespaceState(t.input, t.name)
  if (!r.ok || !r.value) return failure(r.errorCode)
  const bricks = await getBricks(t.tenantId, t.id).catch(() => [])
  const brick = (Object.entries(BRICK_NAMESPACE) as [BrickId, string][])
    .find(([b, ns]) => ns === t.name && bricks.some(row => row.brick === b))?.[0] ?? null
  return NextResponse.json({ ...r.value, brick })
}

export const GET = withPublicApiGuard("k8s-cluster-namespace-get", handleGet)

/** Changes a namespace's labels, annotations, Pod Security level and quota; Kubernetes' own keys stay. */
async function handlePatch(req: Request, ctx: Ctx) {
  const t = await target(ctx, PERMISSIONS.K8S_MANAGE)
  if ('response' in t) return t.response
  const parsed = parseNamespaceSettings(await req.json().catch(() => null))
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const r = await updateNamespace(t.input, t.name, parsed.value)
  const auditBase = { action: 'update' as const, category: 'k8s' as const, resourceType: 'kubernetesNamespace', resourceId: `${t.id}/${t.name}`, resourceName: t.name }
  const details = { cluster: t.cluster.row.name, labels: Object.keys(parsed.value.labels), podSecurity: parsed.value.podSecurity, quota: parsed.value.quota }
  if (!r.ok) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    return failure(r.errorCode)
  }
  await audit({ ...auditBase, status: 'success', details })
  return NextResponse.json({ updated: true })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesNamespace', resourceParam: 'name' }, withPublicApiGuard("k8s-cluster-namespace-update", handlePatch))

/** Deletes a namespace and everything in it. Kubernetes' own namespaces are 409 `protected`. */
async function handleDelete(_req: Request, ctx: Ctx) {
  const t = await target(ctx, PERMISSIONS.K8S_MANAGE)
  if ('response' in t) return t.response
  if (isProtectedNamespace(t.name)) return NextResponse.json({ error: 'protected' }, { status: 409 })
  const r = await deleteNamespace(t.input, t.name)
  const auditBase = { action: 'delete' as const, category: 'k8s' as const, resourceType: 'kubernetesNamespace', resourceId: `${t.id}/${t.name}`, resourceName: t.name }
  if (!r.ok) {
    await audit({ ...auditBase, status: 'failure', details: { cluster: t.cluster.row.name, error: r.errorCode } })
    return failure(r.errorCode)
  }
  await audit({ ...auditBase, status: 'success', details: { cluster: t.cluster.row.name } })
  return NextResponse.json({ deleted: true })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesNamespace', resourceParam: 'name' }, withPublicApiGuard("k8s-cluster-namespace-delete", handleDelete))
