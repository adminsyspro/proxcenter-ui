export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { getPrincipal } from '@/lib/auth/principal'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { parseProjectInput } from '@/lib/k8s/projects/spec'
import { createProject, listProjects } from '@/lib/k8s/projects/repository'
import { projectAccess } from '@/lib/k8s/projects/access'
import { getMemberExposure } from '@/lib/k8s/projects/exposure'
import { exposureRuleState } from '@/lib/k8s/policies/settings'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

/**
 * The projects of a cluster: all of them, with their member counts, for a
 * caller who views the whole cluster; only its own for a project member.
 * `access` says what the caller may do, namespace by namespace;
 * `memberExposure`, how the cluster lets project members expose a Service,
 * and for whoever sees the whole cluster `exposurePolicy`, whether the
 * cluster itself holds them to it (Kyverno rule, off, Audit or Enforce).
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const v = await requireK8sViewCluster(id, { projects: true })
  if (!v.ok) return v.response
  const principal = await getPrincipal()
  if (!principal.ok || !principal.principal) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
  const projects = v.scope.all
    ? await listProjects(v.tenantId, id, { withMembers: true })
    : await listProjects(v.tenantId, id, { only: v.scope.projects.map(p => p.id) })
  const [access, memberExposure, exposurePolicy] = await Promise.all([
    projectAccess(principal.principal, id, v.scope), getMemberExposure(v.tenantId, id), v.scope.all ? exposureRuleState(v.tenantId, id) : Promise.resolve(undefined),
  ])
  return NextResponse.json({ projects, access, memberExposure, ...(exposurePolicy ? { exposurePolicy } : {}) })
}

export const GET = handleGet

/** Creates a project on a cluster: a name, a description, the quota of the namespaces created in it, its network isolation (on unless said otherwise). */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const parsed = parseProjectInput(await req.json().catch(() => null))
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const principal = await getPrincipal()
  const createdBy = principal.ok ? principal.principal?.userId ?? null : null
  const r = await createProject(tenant.tenantId, id, parsed.value, createdBy)
  const auditBase = { action: 'create' as const, category: 'k8s' as const, resourceType: 'kubernetesProject', resourceName: parsed.value.name }
  const details = { cluster: cluster.row.name, quota: parsed.value.quota, networkIsolation: parsed.value.networkIsolation ?? true }
  if ('error' in r) {
    await audit({ ...auditBase, resourceId: `${id}/${parsed.value.name}`, status: 'failure', details: { ...details, error: r.error } })
    return NextResponse.json({ error: r.error }, { status: 409 })
  }
  await audit({ ...auditBase, resourceId: r.project.id, status: 'success', details })
  return NextResponse.json({ project: r.project }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesProject', resourceNameBodyField: 'name' }, handlePost)
