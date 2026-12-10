import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { inPerimeter, k8sClusterPerimeter, requireK8sPermission, requireK8sTenantPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { sanitizeKubeconfig } from '@/lib/k8s/kubeconfig'
import { listClusters, createCluster, toMemberView } from '@/lib/k8s/repository'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { withPublicApiGuard } from '@/lib/api-tokens/routeGuard'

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

  const distro = body.distro === 'k3s' || body.distro === 'kubeadm' ? body.distro : 'generic'
  const id = await createCluster(tenant.tenantId, {
    name,
    distro,
    source: 'imported',
    cred: san.value!,
    proxmoxConnectionId: body.proxmoxConnectionId ?? null,
  })
  await audit({ action: 'create', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, resourceName: name, status: 'success' })
  return NextResponse.json({ id }, { status: 201 })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceNameBodyField: 'name' }, handlePost)

export const GET = withPublicApiGuard("k8s-clusters-list", handleGet)
