export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS, kubernetesNamespaceScope } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { getPrincipal } from '@/lib/auth/principal'
import { findUserInTenant } from '@/lib/rbac/userTargetGuards'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { resolveStrictTenant } from '@/lib/k8s/strictTenant'
import { validLimit, type AccessLimit } from '@/lib/k8s/userAccess/plan'
import { listLimits, setLimit } from '@/lib/k8s/userAccess/service'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const NO_STORE = { 'Cache-Control': 'no-store' }
/** The most people the picker offers: a tenant past it is searched by e-mail on the RBAC page. */
const MAX_CANDIDATES = 500

/** k8s.manage on the cluster, the tenant, and the cluster's name. */
async function gate(id: string) {
  const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
  if (denied) return { response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { response: tenant.response }
  const cluster = await prisma.kubernetesCluster.findFirst({ where: { id, tenantId: tenant.tenantId }, select: { name: true } })
  if (!cluster) return { response: NextResponse.json({ error: 'Cluster not found' }, { status: 404 }) }
  return { tenantId: tenant.tenantId, name: cluster.name }
}

/** The people of the tenant who see something of the cluster: the ones a ceiling means anything for. */
async function candidates(tenantId: string, clusterId: string) {
  const members = await prisma.userTenant.findMany({
    where: { tenantId, user: { enabled: true, serviceAccount: false } },
    select: { user: { select: { id: true, email: true, name: true } } },
    orderBy: { user: { email: 'asc' } },
    take: MAX_CANDIDATES,
  })
  const seen = await Promise.all(members.map(async ({ user }) => {
    const s = await kubernetesNamespaceScope(user.id, PERMISSIONS.K8S_VIEW, clusterId, tenantId)
    return s.all || s.namespaces.size > 0 ? user : null
  }))
  return seen.filter((u): u is NonNullable<typeof u> => u !== null)
}

/** The ceilings put on the personal kubectl accesses of the cluster, and who may get one. */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const g = await gate(id)
  if (g.response) return g.response
  const [limits, users] = await Promise.all([listLimits(id), candidates(g.tenantId, id)])
  return NextResponse.json({ limits, candidates: users }, { headers: NO_STORE })
}

export const GET = handleGet

/**
 * Puts a ceiling on one user's kubeconfig (`read` or `none`), or takes it off
 * (`limit: null`). Its rights in ProxCenter stay as they are; the access it
 * holds follows at once.
 */
async function handlePut(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const g = await gate(id)
  if (g.response) return g.response
  const body = (await req.json().catch(() => null)) as { userId?: unknown; limit?: unknown } | null
  const limit = body?.limit === null ? null : body?.limit
  if (typeof body?.userId !== 'string' || !body.userId || (limit !== null && !validLimit(limit))) {
    return NextResponse.json({ error: 'invalid_limit' }, { status: 400 })
  }
  const target = await findUserInTenant(body.userId, g.tenantId)
  if (!target || target.serviceAccount) return NextResponse.json({ error: 'user_not_found' }, { status: 404 })
  const p = await getPrincipal()
  const setBy = p.ok && p.principal?.userId ? p.principal.userId : null
  const r = await setLimit(g.tenantId, id, target.id, limit as AccessLimit | null, setBy ?? 'unknown')
  await audit({
    action: 'update', category: 'k8s', resourceType: 'kubernetesUserAccessLimit', resourceId: `${id}/${target.id}`, resourceName: target.email,
    status: r.sync.failed > 0 ? 'failure' : 'success', tenantId: g.tenantId,
    details: { cluster: g.name, from: r.before, to: limit, synced: r.sync.checked, pending: r.sync.failed },
  })
  return NextResponse.json({ userId: target.id, limit, pending: r.sync.failed > 0 })
}

export const PUT = withAudit({ category: 'k8s', resourceType: 'kubernetesUserAccessLimit', resourceParam: 'id' }, handlePut)
