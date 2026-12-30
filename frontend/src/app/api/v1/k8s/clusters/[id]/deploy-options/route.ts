export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { namespaceInScope, requireK8sNamespaceScope } from '@/lib/k8s/namespaceScope'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { credToInput } from '@/lib/k8s/orchestrator'
import { validNamespaceName } from '@/lib/k8s/namespaces/spec'
import { readDeployOptions } from '@/lib/k8s/server/deployOptions'
import { getMemberExposure } from '@/lib/k8s/projects/exposure'
import type { ServiceType } from '@/lib/k8s/forms/deployment'

type Ctx = { params: Promise<{ id: string }> }

const STATUS_BY_ERROR: Record<string, number> = { not_found: 404, forbidden: 403, auth_failed: 502, unreachable: 502, config: 502 }

/**
 * What the deployment form offers on the cluster: its storage and ingress
 * classes, whether a LoadBalancer Service would get an address, the Service
 * types the caller may ask for and, with `namespace`, that namespace's
 * ConfigMaps and Secrets by name and key (never a value) and its quotas.
 *
 * k8s.manage on the cluster, or in a project of it: a project member reads
 * the namespaces of its projects only (403 `out_of_project` otherwise). The
 * classes are cluster-wide, which the resources list keeps from a member:
 * their names are all it gets of them here. Read only, the UI's session only.
 */
async function handleGet(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireK8sNamespaceScope(PERMISSIONS.K8S_MANAGE, id)
  if (access.response) return access.response
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const namespace = new URL(req.url).searchParams.get('namespace') || undefined
  if (namespace !== undefined && !validNamespaceName(namespace)) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  if (namespace !== undefined && !namespaceInScope(access.scope, namespace)) return NextResponse.json({ error: 'out_of_project' }, { status: 403 })
  const cluster = await getClusterWithCredential(tenant.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const r = await readDeployOptions(credToInput({ clusterId: id, credentialVersion: cluster.row.credentialVersion, cred: cluster.credential }), namespace)
  if (!r.ok || !r.value) return NextResponse.json({ error: r.errorCode ?? 'unreachable' }, { status: STATUS_BY_ERROR[r.errorCode ?? ''] ?? 502 })
  // A manager of the whole cluster asks for any type; a project member, for those the cluster lets its members have.
  const allowed = access.scope.all ? { nodePort: true, loadBalancer: true } : await getMemberExposure(tenant.tenantId, id)
  const serviceTypes: ServiceType[] = ['ClusterIP', ...(allowed.nodePort ? ['NodePort' as const] : []), ...(allowed.loadBalancer && r.value.loadBalancer ? ['LoadBalancer' as const] : [])]
  return NextResponse.json({ ...r.value, serviceTypes })
}

export const GET = handleGet
