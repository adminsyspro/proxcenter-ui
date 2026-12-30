// /api/v1/compliance/kubernetes/[clusterId]/acceptances
// Risk acceptance of the Kubernetes audit's checks on one cluster: list,
// accept, revoke. Same rules as the Proxmox hardening acceptances.
import { NextResponse } from 'next/server'
import { getRBACContext } from '@/lib/rbac'
import { withAudit } from '@/lib/audit/withAudit'
import { parseAcceptanceInput, serializeAcceptance } from '@/lib/compliance/riskAcceptance'
import { requireAuditedCluster } from '@/lib/k8s/audit/routeAccess'
import { acceptClusterRisk, listClusterAcceptances, revokeClusterRisk } from '@/lib/k8s/audit/service'
import { K8S_CHECK_IDS } from '@/lib/k8s/audit/checks'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ clusterId: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const { clusterId } = await ctx.params
  const access = await requireAuditedCluster(clusterId)
  if (!access.ok) return access.response
  const now = new Date()
  const rows = await listClusterAcceptances(access.tenantId, clusterId)
  return NextResponse.json({ data: rows.map(row => serializeAcceptance(row, now)) })
}

async function handlePost(req: Request, ctx: Ctx) {
  const { clusterId } = await ctx.params
  const access = await requireAuditedCluster(clusterId)
  if (!access.ok) return access.response
  const input = parseAcceptanceInput(await req.json().catch(() => null), new Date(), K8S_CHECK_IDS)
  if (typeof input === 'string') return NextResponse.json({ error: input }, { status: 400 })
  // The name kept with the acceptance: the signed-in user, or the API token.
  const principal = (await getRBACContext())?.principal
  const acceptedBy = principal?.userEmail || (principal?.tokenId ? `API token ${principal.tokenId}` : 'unknown')
  const saved = await acceptClusterRisk(access.tenantId, clusterId, input, acceptedBy)
  return NextResponse.json({ data: serializeAcceptance(saved) })
}

async function handleDelete(req: Request, ctx: Ctx) {
  const { clusterId } = await ctx.params
  const access = await requireAuditedCluster(clusterId)
  if (!access.ok) return access.response
  const checkId = new URL(req.url).searchParams.get('checkId') || ''
  if (!K8S_CHECK_IDS.includes(checkId)) return NextResponse.json({ error: 'Unknown check' }, { status: 400 })
  const removed = await revokeClusterRisk(access.tenantId, clusterId, checkId)
  if (!removed) return NextResponse.json({ error: 'No risk acceptance for this check' }, { status: 404 })
  return NextResponse.json({ success: true })
}

const AUDIT = { category: 'security', resourceType: 'k8s_compliance_risk_acceptance', resourceParam: 'clusterId' } as const

export const POST = withAudit({ ...AUDIT, action: 'create', resourceNameBodyField: 'check_id' }, handlePost)
export const DELETE = withAudit({ ...AUDIT, action: 'delete' }, handleDelete)
