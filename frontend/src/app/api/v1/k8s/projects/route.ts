export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { inPerimeter, k8sClusterPerimeter, requireK8sPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { listTenantProjects } from '@/lib/k8s/projects/repository'

/**
 * The projects of the tenant's clusters the caller views whole, named with
 * their cluster: the targets the RBAC page offers for the "Kubernetes
 * project" scope.
 */
export async function GET() {
  const denied = await requireK8sPermission(PERMISSIONS.K8S_VIEW)
  if (denied) return denied
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return tenant.response
  const perimeter = await k8sClusterPerimeter(PERMISSIONS.K8S_VIEW)
  if ('response' in perimeter) return perimeter.response
  const projects = (await listTenantProjects(tenant.tenantId)).filter(p => inPerimeter(perimeter, p.clusterId))
  return NextResponse.json({ projects })
}
