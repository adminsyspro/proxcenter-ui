export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { parseNamespaceCreate } from '@/lib/k8s/namespaces/spec'
import { createNamespace } from '@/lib/k8s/server/namespaceOps'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

const STATUS_BY_ERROR: Record<string, number> = { conflict: 409, forbidden: 403, not_found: 404, auth_failed: 502, unreachable: 502, config: 502 }

/**
 * Creates a namespace with its labels, annotations, Pod Security level and
 * quota (plus default requests for the containers that set none). A quota the
 * cluster refuses leaves the namespace created: `quotaError` says why.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, (await ctx.params).id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const { id } = await ctx.params

  const parsed = parseNamespaceCreate(await req.json().catch(() => null))
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const spec = parsed.value

  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const r = await createNamespace(credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential }), spec)
  const auditBase = { action: 'create' as const, category: 'k8s' as const, resourceType: 'kubernetesNamespace', resourceId: `${id}/${spec.name}`, resourceName: spec.name }
  const details = { cluster: cluster.row.name, labels: Object.keys(spec.labels), podSecurity: spec.podSecurity, quota: spec.quota }
  if (!r.ok || !r.value) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    return NextResponse.json({ error: r.errorCode }, { status: STATUS_BY_ERROR[r.errorCode ?? ''] ?? 502 })
  }
  await audit({ ...auditBase, status: 'success', details: { ...details, quotaError: r.value.quotaError } })
  return NextResponse.json({ name: spec.name, quotaError: r.value.quotaError }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesNamespace', resourceNameBodyField: 'name' }, withPublicApiGuard("k8s-cluster-namespace-create", handlePost))
