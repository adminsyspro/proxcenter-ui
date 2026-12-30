export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { isProtectedNamespace, parseNamespaceCreate } from '@/lib/k8s/namespaces/spec'
import { DEFAULT_PROJECT_POD_SECURITY, PROJECT_POD_SECURITY } from '@/lib/k8s/projects/spec'
import { addProjectNamespace, forgetNamespace, getProject } from '@/lib/k8s/projects/repository'
import { createNamespace } from '@/lib/k8s/server/namespaceOps'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { clusterProjectsChanged } from '@/lib/k8s/userAccess/hooks'
import { resyncProject } from '@/lib/k8s/projects/network'

type Ctx = { params: Promise<{ id: string }> }

const STATUS_BY_ERROR: Record<string, number> = { conflict: 409, forbidden: 403, not_found: 404, auth_failed: 502, unreachable: 502, config: 502 }

/**
 * Who creates the namespace: k8s.manage on the whole cluster creates any,
 * in a project or not; a project owner (k8s.namespaces in that project)
 * creates one in its project only, with the project's quota and a Pod
 * Security level that is never privileged.
 */
async function creator(id: string, projectId: string | null): Promise<{ ownerOnly: boolean } | { response: Response }> {
  const clusterDenied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (!clusterDenied) return { ownerOnly: false }
  if (!projectId || clusterDenied.status !== 403) return { response: clusterDenied }
  const access = await requireK8sNamespaceScope(PERMISSIONS.K8S_NAMESPACES, id)
  if (access.response) return { response: access.response }
  if (access.scope.all || !access.scope.projects.some(p => p.id === projectId)) return { response: clusterDenied }
  return { ownerOnly: true }
}

/**
 * Creates a namespace with its labels, annotations, Pod Security level and
 * quota (plus default requests for the containers that set none). A quota the
 * cluster refuses leaves the namespace created: `quotaError` says why. With
 * `project`, the namespace is created in that project of the cluster: its
 * label, its quota unless one is given (always for a project owner), and the
 * project's network isolation (`networkErrors`: the namespaces the cluster refused).
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const projectId = typeof body?.project === 'string' && body.project ? body.project : null
  const who = await creator(id, projectId)
  if ('response' in who) return who.response
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response

  const parsed = parseNamespaceCreate(body)
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const spec = parsed.value
  // Kubernetes' own names and ProxCenter's: never created from here, least of all in a project.
  if (isProtectedNamespace(spec.name)) return NextResponse.json({ error: 'invalid_name' }, { status: 400 })

  const project = projectId ? await getProject(tenant.tenantId, id, projectId) : null
  if (projectId && !project) return NextResponse.json({ error: 'project_not_found' }, { status: 404 })
  if (project) {
    spec.quota = who.ownerOnly ? project.quota : spec.quota ?? project.quota
    // A project namespace is never privileged, whoever creates it: its members
    // apply through ProxCenter's credential and open pod terminals there.
    spec.podSecurity = spec.podSecurity ?? DEFAULT_PROJECT_POD_SECURITY
    if (!PROJECT_POD_SECURITY.includes(spec.podSecurity)) return NextResponse.json({ error: 'invalid_pod_security' }, { status: 400 })
  }

  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const input = credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential })
  const r = await createNamespace(
    input,
    spec,
    project ? { project: project.name } : {},
  )
  const auditBase = { action: 'create' as const, category: 'k8s' as const, resourceType: 'kubernetesNamespace', resourceId: `${id}/${spec.name}`, resourceName: spec.name }
  const details = { cluster: cluster.row.name, labels: Object.keys(spec.labels), podSecurity: spec.podSecurity, quota: spec.quota, project: project?.name ?? null }
  if (!r.ok || !r.value) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    return NextResponse.json({ error: r.errorCode }, { status: STATUS_BY_ERROR[r.errorCode ?? ''] ?? 502 })
  }
  // The namespace did not exist: a row naming it is left from one deleted outside ProxCenter.
  await forgetNamespace(id, spec.name)
  let networkErrors: Awaited<ReturnType<typeof resyncProject>> = []
  if (project) {
    await addProjectNamespace(project.id, id, spec.name)
    // The members' personal kubectl accesses reach the new namespace too.
    await clusterProjectsChanged(id)
    networkErrors = await resyncProject(tenant.tenantId, id, project.id, input, { membershipChanged: true })
  }
  await audit({ ...auditBase, status: 'success', details: { ...details, quotaError: r.value.quotaError, networkErrors } })
  return NextResponse.json({ name: spec.name, quotaError: r.value.quotaError, networkErrors }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesNamespace', resourceNameBodyField: 'name' }, withPublicApiGuard("k8s-cluster-namespace-create", handlePost))
