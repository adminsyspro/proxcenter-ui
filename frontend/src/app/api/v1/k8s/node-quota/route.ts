import { NextResponse } from 'next/server'

import { PERMISSIONS } from '@/lib/rbac'
import { requireK8sPermission } from '@/lib/k8s/requireK8sPermission'
import { k8sNodeQuotaFigures } from '@/lib/k8s/license/nodeUsage'
import { K8S_NODE_COUNT_UNAVAILABLE } from '@/lib/k8s/license/nodeQuota'
import { usageForCaller } from '@/lib/k8s/license/audience'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * The K8S add-on quota, for the Kubernetes page banner, the deploy wizard,
 * the add-workers and import dialogs. The provider side reads the nodes
 * licensed and in use (every tenant together); a tenant only `{ full }`.
 */
export async function GET() {
  const denied = await requireK8sPermission(PERMISSIONS.K8S_VIEW)
  if (denied) return denied
  try {
    const { licensed, used } = await k8sNodeQuotaFigures()
    return NextResponse.json(await usageForCaller({ licensed, used }))
  } catch (e) {
    console.error('[k8s-quota] node usage unreadable:', e instanceof Error ? e.message : 'unknown error')
    return NextResponse.json({ error: K8S_NODE_COUNT_UNAVAILABLE }, { status: 503 })
  }
}
