export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { findRegistry, connOf } from '@/lib/k8s/registries/repository'
import { parsePullSecretRequest, parsePullSecretTarget, dockerConfigJson } from '@/lib/k8s/registries/pullSecret'
import { applyPullSecret, deletePullSecret } from '@/lib/k8s/server/registryOps'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

type Ctx = { params: Promise<{ id: string }> }

const STATUS_BY_ERROR: Record<string, number> = { not_found: 404, conflict: 409, forbidden: 403, auth_failed: 502, unreachable: 502, config: 502 }

/**
 * Writes an image pull secret for one of the tenant's registries into a
 * namespace of the cluster, and adds it to a service account if asked. The
 * registry's credentials go to the cluster, never into the answer or the audit.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, (await ctx.params).id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const { id } = await ctx.params

  const parsed = parsePullSecretRequest(await req.json().catch(() => null))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 })
  const spec = parsed.value

  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const registry = await findRegistry(tenant.tenantId, spec.registryId)
  if (!registry) return NextResponse.json({ error: 'Registry not found' }, { status: 404 })
  const conn = connOf(registry)
  if (!conn.username || !conn.secret) return NextResponse.json({ error: 'no_credentials' }, { status: 400 })

  const r = await applyPullSecret(
    credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential }),
    {
      namespace: spec.namespace,
      name: spec.name,
      dockerConfigJson: dockerConfigJson(conn.registryHost, conn.username, conn.secret),
      registryName: registry.name,
      registryId: registry.id,
      serviceAccount: spec.serviceAccount ?? undefined,
    },
  )
  const details = { cluster: cluster.row.name, namespace: spec.namespace, registry: registry.name, serviceAccount: spec.serviceAccount }
  const auditBase = {
    action: 'create' as const,
    category: 'k8s' as const,
    resourceType: 'kubernetesPullSecret',
    resourceId: `${id}/${spec.namespace}/${spec.name}`,
    resourceName: spec.name,
  }
  if (!r.ok || !r.value) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    return NextResponse.json({ error: r.errorCode }, { status: STATUS_BY_ERROR[r.errorCode ?? ''] ?? 502 })
  }
  await audit({ ...auditBase, action: r.value.created ? 'create' : 'update', status: 'success', details: { ...details, ...r.value } })
  return NextResponse.json(r.value, { status: r.value.created ? 201 : 200 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesPullSecret', resourceNameBodyField: 'name' }, withPublicApiGuard("k8s-cluster-pull-secret", handlePost))

/**
 * Removes an image pull secret ProxCenter wrote (`?namespace=&name=`): from the
 * service accounts of its namespace that list it, then the secret itself. A
 * secret ProxCenter did not write is 409 and stays.
 */
async function handleDelete(req: Request, ctx: Ctx) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, (await ctx.params).id)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const { id } = await ctx.params
  const sp = new URL(req.url).searchParams
  const target = parsePullSecretTarget(sp.get('namespace'), sp.get('name'))
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: 400 })
  const { namespace, name } = target.value

  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const r = await deletePullSecret(
    credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential }),
    namespace,
    name,
  )
  const auditBase = {
    action: 'delete' as const,
    category: 'k8s' as const,
    resourceType: 'kubernetesPullSecret',
    resourceId: `${id}/${namespace}/${name}`,
    resourceName: name,
  }
  const details = { cluster: cluster.row.name, namespace }
  if (!r.ok || !r.value) {
    await audit({ ...auditBase, status: 'failure', details: { ...details, error: r.errorCode } })
    return NextResponse.json({ error: r.errorCode }, { status: STATUS_BY_ERROR[r.errorCode ?? ''] ?? 502 })
  }
  await audit({ ...auditBase, status: 'success', details: { ...details, serviceAccounts: r.value.serviceAccounts } })
  return NextResponse.json(r.value)
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesPullSecret' }, withPublicApiGuard("k8s-cluster-pull-secret-delete", handleDelete))
