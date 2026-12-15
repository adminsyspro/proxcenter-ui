// /api/v1/k8s/clusters/[id]/policies/network
// The Network tab of the Policies view, which needs no Kyverno. GET (k8s.view;
// a project member, its namespaces only) reads per namespace whether it
// filters its inbound traffic, its policies and who wrote them, its project's
// isolation and how many of its applications a policy protects; read when
// the tab opens, never polled. POST writes one of the tab's inbound rules in
// a namespace, DELETE removes one: k8s.manage on the whole cluster, or
// k8s.namespaces in the namespace's project (its owners). Kubernetes' own
// namespaces are never written to, and a policy ProxCenter did not write is
// never replaced nor removed.
export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { isProtectedNamespace, validNamespaceName } from '@/lib/k8s/namespaces/spec'
import { listProjects, projectNetworkOfNamespace } from '@/lib/k8s/projects/repository'
import { enforcedRules } from '@/lib/k8s/policies/settings'
import { buildNetworkView } from '@/lib/k8s/network/view'
import { isPresetName, parsePreset, presetName, presetPolicy } from '@/lib/k8s/network/presets'
import { readClusterNetwork, readSystemSources, removePresetPolicy, writePresetPolicy } from '@/lib/k8s/server/networkIsolation'
import { byCodeUnit } from '@/lib/codeUnitOrder'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const NO_STORE = { 'Cache-Control': 'no-store' }
const WRITE_STATUS: Record<string, number> = {
  foreign_policy: 409, not_in_project: 409, no_ingress_controller: 409, protected: 409, not_found: 404, forbidden: 403, conflict: 409,
}

/** Where the caller writes the tab's rules: every namespace (k8s.manage on the cluster), those of the projects it owns, or none. */
async function writer(id: string): Promise<{ all: true; projects?: undefined; namespaces?: undefined } | { all: false; projects: string[]; namespaces: Set<string> }> {
  if (!(await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id))) return { all: true }
  const owner = await requireK8sNamespaceScope(PERMISSIONS.K8S_NAMESPACES, id)
  if (owner.response) return { all: false, projects: [], namespaces: new Set() }
  if (owner.scope.all) return { all: true }
  return { all: false, projects: owner.scope.projects.map(p => p.id), namespaces: owner.scope.namespaces }
}

async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const scope = access.scope
  const read = await readClusterNetwork(access.input, scope.all ? null : [...scope.namespaces].sort(byCodeUnit))
  if (read.ok === false) return readFailure(read.errorCode)
  const [projects, w, enforced] = await Promise.all([
    scope.all ? listProjects(access.tenantId, id) : listProjects(access.tenantId, id, { only: scope.projects.map(p => p.id) }),
    writer(id),
    enforcedRules(access.tenantId, id),
  ])
  const view = buildNetworkView({
    ...read.value,
    projects,
    editable: ns => !isProtectedNamespace(ns) && (w.all || w.namespaces.has(ns)),
    reapply: pid => w.all || w.projects.includes(pid),
    guardedByKyverno: enforced.includes('protect-proxcenter-objects'),
    scope: scope.all ? 'cluster' : 'projects',
  })
  return NextResponse.json(view, { headers: NO_STORE })
}

export const GET = handleGet

/** The namespace of a write, and whether the caller writes there. */
async function writeTarget(id: string, body: Record<string, unknown> | null): Promise<{ namespace: string } | { response: Response }> {
  const namespace = body?.namespace
  if (!validNamespaceName(namespace)) return { response: NextResponse.json({ error: 'invalid_name' }, { status: 400 }) }
  const w = await writer(id)
  if (!w.all && !w.namespaces.has(namespace)) {
    return { response: NextResponse.json({ error: `Permission denied: ${PERMISSIONS.K8S_NAMESPACES}` }, { status: 403 }) }
  }
  if (isProtectedNamespace(namespace)) return { response: NextResponse.json({ error: 'protected' }, { status: 409 }) }
  return { namespace }
}

/** Writes one inbound rule (`preset`) in a namespace: created, or replacing the one ProxCenter wrote before. */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const target = await writeTarget(id, body)
  if ('response' in target) return target.response
  const parsed = parsePreset(body)
  if (parsed.ok === false) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const request = { ...parsed.value, namespace: target.namespace }
  const [project, system] = await Promise.all([
    request.preset === 'same-project' ? projectNetworkOfNamespace(id, target.namespace) : Promise.resolve(null),
    request.preset === 'from-ingress' ? readSystemSources(access.input) : Promise.resolve(null),
  ])
  const auditBase = {
    action: 'create' as const, category: 'k8s' as const, resourceType: 'kubernetesNetworkPolicy',
    resourceId: `${id}/${target.namespace}/${presetName(request)}`, resourceName: presetName(request),
  }
  const details = { cluster: access.clusterName, namespace: target.namespace, preset: request.preset, ...(request.cidr ? { cidr: request.cidr, ports: request.ports } : {}) }
  const built = presetPolicy(request, { projectNamespaces: project?.namespaces, ingress: system?.ingress })
  if (built.ok === false) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: built.error } })
    return NextResponse.json({ error: built.error }, { status: 409 })
  }
  const r = await writePresetPolicy(access.input, built.policy)
  if (r.ok === false) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    return NextResponse.json({ error: r.errorCode }, { status: WRITE_STATUS[r.errorCode] ?? 502 })
  }
  await audit({ ...auditBase, action: r.replaced ? 'update' : 'create', status: 'success', details })
  return NextResponse.json({ name: presetName(request), replaced: r.replaced }, { status: r.replaced ? 200 : 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesNetworkPolicy' }, handlePost)

/** Removes one of the tab's rules; never the project's isolation (its project's setting), never a policy ProxCenter did not write. */
async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW, { projects: true })
  if (!access.ok) return access.response
  const target = await writeTarget(id, body)
  if ('response' in target) return target.response
  const name = body?.name
  if (!isPresetName(name)) return NextResponse.json({ error: 'not_removable' }, { status: 400 })
  const r = await removePresetPolicy(access.input, target.namespace, name)
  await audit({
    action: 'delete', category: 'k8s', resourceType: 'kubernetesNetworkPolicy', resourceId: `${id}/${target.namespace}/${name}`, resourceName: name,
    status: r.ok ? 'success' : 'failure', details: { cluster: access.clusterName, namespace: target.namespace, ...(r.ok === false ? { error: r.errorCode } : {}) },
  })
  if (r.ok === false) return NextResponse.json({ error: r.errorCode }, { status: WRITE_STATUS[r.errorCode] ?? 502 })
  return NextResponse.json({ removed: name })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesNetworkPolicy' }, handleDelete)
