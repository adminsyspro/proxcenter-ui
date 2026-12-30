export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { requireHelmCluster } from '@/lib/k8s/helm/routeAccess'
import { getMemberExposure, parseMemberExposure, setMemberExposure } from '@/lib/k8s/projects/exposure'
import { resyncExposureRule } from '@/lib/k8s/policies/settings'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

/**
 * Which Service exposures (NodePort, LoadBalancer) the members of the
 * cluster's projects may ask for when they deploy through ProxCenter, and
 * in the cluster itself once the Kyverno rule that follows it is on: its
 * policy is written first with the new setting, which is kept only then
 * (502 policy_sync_failed otherwise, nothing changed).
 * k8s.manage on the whole cluster: a project member never changes it.
 */
async function handlePatch(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const access = await requireHelmCluster(id, PERMISSIONS.K8S_MANAGE)
  if (!access.ok) return access.response
  const value = parseMemberExposure(await req.json().catch(() => null))
  if (!value) return NextResponse.json({ error: 'invalid_request' }, { status: 400 })
  const before = await getMemberExposure(access.tenantId, id)
  // The cluster's rule first: a setting kept while the cluster still holds the old one would say what is not.
  const policySync = await resyncExposureRule(access.tenantId, id, access.input, value).catch(() => 'failed' as const)
  if (policySync === 'failed') {
    await audit({
      action: 'update', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, status: 'failure',
      details: { memberExposure: value, before, policySync },
    })
    return NextResponse.json({ error: 'policy_sync_failed' }, { status: 502 })
  }
  const saved = await setMemberExposure(access.tenantId, id, value)
  if (!saved) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesCluster', resourceId: id, status: 'success',
    details: { memberExposure: value, before, ...(policySync === 'synced' ? { policySync } : {}) },
  })
  return NextResponse.json({ memberExposure: value, policySync })
}

export const PATCH = withAudit({ category: 'k8s', resourceType: 'kubernetesCluster', resourceParam: 'id' }, handlePatch)
