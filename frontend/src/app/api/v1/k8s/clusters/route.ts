import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { inPerimeter, k8sClusterPerimeter, requireK8sPermission, requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { sanitizeKubeconfig } from '@/lib/k8s/kubeconfig'
import { listClusters, createCluster, toMemberView } from '@/lib/k8s/repository'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'
import { readClusterNodes } from '@/lib/k8s/license/clusterCount'
import { refusalCode, withK8sNodeQuota } from '@/lib/k8s/license/nodeUsage'
import { quotaResponseForCaller } from '@/lib/k8s/license/audience'
import { linkableConnection } from '@/lib/k8s/linkedConnection'

async function handleGet() {
  const denied = await requireK8sPermission(PERMISSIONS.K8S_VIEW)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const perimeter = await k8sClusterPerimeter(PERMISSIONS.K8S_VIEW, { projects: true })
  if ('response' in perimeter) return perimeter.response
  // Those it views as a whole; the others only through its projects.
  const whole = await k8sClusterPerimeter(PERMISSIONS.K8S_VIEW)
  if ('response' in whole) return whole.response
  // Only the clusters the caller may view: all of them, or those of its cluster
  // grants and of its projects; a project's cluster reduced to its name and state.
  const clusters = (await listClusters(tenant.tenantId))
    .filter((c: { id: string }) => inPerimeter(perimeter, c.id))
    .map((c: { id: string }) => (inPerimeter(whole, c.id) ? c : toMemberView(c)))
  return NextResponse.json({ clusters }, { status: 200 })
}

async function handlePost(req: Request) {
  const denied = await requireK8sTenantPermission(PERMISSIONS.K8S_MANAGE)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response

  const body = await req.json().catch(() => null)
  const name: string = body?.name
  const kubeconfig: string = body?.kubeconfig
  const context: string = body?.context
  if (typeof name !== 'string' || !name || typeof kubeconfig !== 'string' || typeof context !== 'string' || !context) {
    return NextResponse.json({ error: 'name, kubeconfig, context required' }, { status: 400 })
  }

  const san = sanitizeKubeconfig(kubeconfig, context, { allowInsecure: !!body.allowInsecure })
  if (!san.ok) {
    await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: name, status: 'failure' })
    return NextResponse.json({ rejections: san.rejections, error: san.error }, { status: 400 })
  }

  // The K8S add-on is licensed per node: the cluster's nodes are read before
  // the transaction, then counted with every tenant's under the orchestrator's
  // lock. A cluster whose nodes cannot be counted is not added blind: the
  // refusal says why (did not answer, may not read the node list, other).
  const read = await readClusterNodes(san.value!)
  if ('response' in read) {
    await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: name, status: 'failure', details: { error: await refusalCode(read.response) } })
    return read.response
  }
  const nodes = read.total

  // Linked only to a connection of the tenant the caller may view (or to none).
  const link = await linkableConnection(tenant.tenantId, body.proxmoxConnectionId ?? null)
  if (!link.ok) return NextResponse.json({ error: 'invalid_connection' }, { status: 400 })

  const distro = body.distro === 'k3s' || body.distro === 'kubeadm' ? body.distro : 'generic'
  const created = await withK8sNodeQuota(nodes, tx => createCluster(tenant.tenantId, {
    name,
    distro,
    source: 'imported',
    cred: san.value!,
    proxmoxConnectionId: link.id,
    nodes: { ready: read.ready, total: nodes },
  }, tx))
  if ('response' in created) {
    await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceName: name, status: 'failure', details: { error: await refusalCode(created.response) } })
    return quotaResponseForCaller(created.response)
  }
  const id = created.value
  await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: name, status: 'success' })
  return NextResponse.json({ id }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceNameBodyField: 'name' }, handlePost)

export const GET = withPublicApiGuard("k8s-clusters-list", handleGet)
