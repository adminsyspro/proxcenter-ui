export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { namespaceInScope, requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { getBricks } from '@/lib/k8s/infra/repo'
import { BRICK_NAMESPACE, type BrickId } from '@/lib/k8s/infra/bricks'
import { isProtectedNamespace, parseNamespaceSettings, validNamespaceName } from '@/lib/k8s/namespaces/spec'
import { deleteNamespace, readNamespaceState, updateNamespace } from '@/lib/k8s/server/namespaceOps'
import { forgetNamespace, projectOfNamespace } from '@/lib/k8s/projects/repository'
import { resyncProject } from '@/lib/k8s/projects/network'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { PROJECT_POD_SECURITY } from '@/lib/k8s/projects/spec'

type Ctx = { params: Promise<{ id: string; name: string }> }

const STATUS_BY_ERROR: Record<string, number> = { conflict: 409, forbidden: 403, not_found: 404, auth_failed: 502, unreachable: 502, config: 502 }
const failure = (code: string | undefined) => NextResponse.json({ error: code }, { status: STATUS_BY_ERROR[code ?? ''] ?? 502 })

type Target =
  | { response: Response }
  | { id: string; name: string; tenantId: string; cluster: NonNullable<Awaited<ReturnType<typeof getClusterWithCredential>>>; input: ReturnType<typeof credToInput> }

/**
 * The namespace of the path and its cluster, for a caller holding `permission`
 * on the whole cluster or, when `project` says so, in the project that holds
 * this namespace (k8s.view to read it, k8s.namespaces to delete it). A
 * namespace outside the caller's projects is refused as the cluster is.
 */
async function target(ctx: Ctx, permission: string, project?: string): Promise<Target> {
  const { id, name } = await ctx.params
  const denied = await requireK8sClusterPermission(permission, id)
  if (denied) {
    if (!project || denied.status !== 403) return { response: denied }
    const access = await requireK8sNamespaceScope(project, id)
    if (access.response || access.scope.all || !namespaceInScope(access.scope, name)) return { response: denied }
  }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { response: tenant.response as Response }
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
  const t = await target(ctx, PERMISSIONS.K8S_VIEW, PERMISSIONS.K8S_VIEW)
  if ('response' in t) return t.response
  const r = await readNamespaceState(t.input, t.name)
  if (!r.ok || !r.value) return failure(r.errorCode)
  const bricks = await getBricks(t.tenantId, t.id).catch(() => [])
  const brick = (Object.entries(BRICK_NAMESPACE) as [BrickId, string][])
    .find(([b, ns]) => ns === t.name && bricks.some(row => row.brick === b))?.[0] ?? null
  const project = await projectOfNamespace(t.id, t.name)
  return NextResponse.json({ ...r.value, brick, project })
}

export const GET = withPublicApiGuard("k8s-cluster-namespace-get", handleGet)

/** Changes a namespace's labels, annotations, Pod Security level and quota; Kubernetes' own keys stay. */
async function handlePatch(req: Request, ctx: Ctx) {
  const t = await target(ctx, PERMISSIONS.K8S_MANAGE)
  if ('response' in t) return t.response
  const parsed = parseNamespaceSettings(await req.json().catch(() => null))
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  // A project's namespace keeps a project level: privileged, or none, would let
  // its members' pods reach the node.
  const level = parsed.value.podSecurity
  if ((!level || !PROJECT_POD_SECURITY.includes(level)) && (await projectOfNamespace(t.id, t.name))) {
    return NextResponse.json({ error: 'project_pod_security' }, { status: 409 })
  }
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

/**
 * Deletes a namespace and everything in it, and takes it out of its project
 * (whose other namespaces stop letting it in). Kubernetes' own namespaces are
 * 409 `protected`. A project owner deletes the namespaces of its project.
 */
async function handleDelete(_req: Request, ctx: Ctx) {
  const t = await target(ctx, PERMISSIONS.K8S_MANAGE, PERMISSIONS.K8S_NAMESPACES)
  if ('response' in t) return t.response
  if (isProtectedNamespace(t.name)) return NextResponse.json({ error: 'protected' }, { status: 409 })
  const r = await deleteNamespace(t.input, t.name)
  const auditBase = { action: 'delete' as const, category: 'k8s' as const, resourceType: 'kubernetesNamespace', resourceId: `${t.id}/${t.name}`, resourceName: t.name }
  if (!r.ok) {
    await audit({ ...auditBase, status: 'failure', details: { cluster: t.cluster.row.name, error: r.errorCode } })
    return failure(r.errorCode)
  }
  const project = await projectOfNamespace(t.id, t.name)
  await forgetNamespace(t.id, t.name)
  const networkErrors = project ? await resyncProject(t.tenantId, t.id, project.id, t.input, { membershipChanged: true }) : []
  await audit({ ...auditBase, status: 'success', details: { cluster: t.cluster.row.name, ...(networkErrors.length ? { networkErrors } : {}) } })
  return NextResponse.json({ deleted: true })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesNamespace', resourceParam: 'name' }, withPublicApiGuard("k8s-cluster-namespace-delete", handleDelete))
