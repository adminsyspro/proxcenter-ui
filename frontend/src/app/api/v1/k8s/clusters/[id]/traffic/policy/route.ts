export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster, readFailure } from '@/lib/k8s/helm/routeAccess'
import { isNamespace } from '@/lib/k8s/helm/release'
import { applyPolicySuggestion, getPolicySuggestion, removeManagedPolicy } from '@/lib/k8s/server/trafficPolicy'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

const OBJECT_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/
const STATUS: Record<string, number> = { no_selector: 422, system_workload: 422, foreign_policy: 409, conflict: 409 }

function target(namespace: unknown, workload: unknown): { namespace: string; workload: string } | null {
  return isNamespace(namespace) && typeof workload === 'string' && workload.length <= 253 && OBJECT_NAME_RE.test(workload) ? { namespace, workload } : null
}

/** Node ids of sources to leave out: at most 100, each a short id as the traffic graph writes them. */
function excludeOf(raw: unknown): Set<string> | null {
  if (raw === undefined || raw === null) return new Set()
  const list = Array.isArray(raw) ? raw : null
  if (!list || list.length > 100 || list.some(x => typeof x !== 'string' || !x || x.length > 300)) return null
  return new Set(list as string[])
}

function failure(errorCode: string | undefined): Response {
  if (errorCode && STATUS[errorCode]) return NextResponse.json({ error: errorCode }, { status: STATUS[errorCode] })
  return readFailure(errorCode)
}

/** The ingress NetworkPolicy suggested for a workload from the traffic seen towards it: ?namespace=&workload=&exclude=<node id>... */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const q = new URL(req.url).searchParams
  const t = target(q.get('namespace'), q.get('workload'))
  const exclude = excludeOf(q.getAll('exclude'))
  if (!t || !exclude) return NextResponse.json({ error: 'invalid_query' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_VIEW)
  if (!access.ok) return access.response
  const r = await getPolicySuggestion(access.input, t.namespace, t.workload, exclude)
  if (!r.ok || !r.value) return failure(r.errorCode)
  return NextResponse.json(r.value)
}

/** Applies the suggestion, computed again here: { namespace, workload, exclude? }. */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const body = await req.json().catch(() => null)
  const t = target(body?.namespace, body?.workload)
  const exclude = excludeOf(body?.exclude)
  if (!t || !exclude) return NextResponse.json({ error: 'invalid_body' }, { status: 400 })
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const s = await getPolicySuggestion(access.input, t.namespace, t.workload, exclude)
  if (!s.ok || !s.value) return failure(s.errorCode)
  const r = await applyPolicySuggestion(access.input, s.value)
  const auditBase = {
    action: 'update' as const,
    category: 'k8s' as const,
    resourceType: 'kubernetesNetworkPolicy',
    resourceId: `${id}/${t.namespace}/${s.value.name}`,
    resourceName: s.value.name,
  }
  const details = { cluster: access.clusterName, namespace: t.namespace, workload: t.workload, allowed: s.value.allowed.map(a => a.id), excluded: s.value.excluded.map(a => a.id) }
  if (!r.ok || !r.value) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    return failure(r.errorCode)
  }
  await audit({ ...auditBase, status: 'success', details: { ...details, replaced: r.value.replaced } })
  return NextResponse.json({ ...r.value, policy: s.value.policy })
}

/** Removes a NetworkPolicy ProxCenter wrote: ?namespace=&name=. Any other policy is left alone (409). */
async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const q = new URL(req.url).searchParams
  const namespace = q.get('namespace')
  const name = q.get('name')
  if (!isNamespace(namespace) || typeof name !== 'string' || name.length > 253 || !OBJECT_NAME_RE.test(name)) {
    return NextResponse.json({ error: 'invalid_query' }, { status: 400 })
  }
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const r = await removeManagedPolicy(access.input, namespace, name)
  const entry = {
    action: 'delete' as const,
    category: 'k8s' as const,
    resourceType: 'kubernetesNetworkPolicy',
    resourceId: `${id}/${namespace}/${name}`,
    resourceName: name,
    details: { cluster: access.clusterName, namespace, ...(r.ok ? {} : { error: r.errorCode }) },
  }
  await audit({ ...entry, status: r.ok ? 'success' : 'failure' })
  if (!r.ok) return failure(r.errorCode)
  return NextResponse.json({ success: true })
}

export const GET = withPublicApiGuard("k8s-traffic-policy", handleGet)
export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesNetworkPolicy' }, withPublicApiGuard("k8s-traffic-policy-apply", handlePost))
export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesNetworkPolicy', action: 'delete' }, withPublicApiGuard("k8s-traffic-policy-remove", handleDelete))
