export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { prisma } from '@/lib/db/prisma'
import { getPrincipal } from '@/lib/auth/principal'
import { verifyReauthCredentials } from '@/lib/auth/totp-admin'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { getClusterWithCredential } from '@/lib/k8s/repository'
import { getAccess, getLimit, issueUserAccess, listAccesses, revokeOne, userGrants } from '@/lib/k8s/userAccess/service'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const NO_STORE = { 'Cache-Control': 'no-store' }

/** The signed-in person behind the request: a personal access is never handed to an API token. */
async function sessionUser(): Promise<{ id: string; email: string; password: string | null; totpEnabled: boolean } | null> {
  const r = await getPrincipal()
  const p = r.ok ? r.principal : null
  if (!p || p.kind !== 'session' || !p.userId) return null
  const u = await prisma.user.findUnique({ where: { id: p.userId }, select: { id: true, email: true, password: true, totpEnabled: true, enabled: true, serviceAccount: true } })
  if (!u || !u.enabled || u.serviceAccount) return null
  return { id: u.id, email: u.email, password: u.password, totpEnabled: u.totpEnabled }
}

/**
 * The caller's personal kubectl access to the cluster: whether the cluster
 * offers it, what its rights would give, the access it holds, and what it
 * still lacks (a second factor), and the ceiling an administrator put on it.
 * An administrator of the cluster also reads
 * every access of the cluster.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  const user = await sessionUser()
  if (!user) return NextResponse.json({ error: 'session_required' }, { status: 403 })
  const canManage = (await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)) === null
  const [grants, limit, accesses] = await Promise.all([
    userGrants(user.id, gate.tenantId, id),
    getLimit(id, user.id),
    canManage ? listAccesses(id) : Promise.resolve(null),
  ])
  return NextResponse.json({
    enabled: !!gate.cluster.userAccessEnabled,
    ttlHours: gate.cluster.userAccessTtlHours,
    twoFactor: user.totpEnabled,
    passwordRequired: !!user.password,
    grants,
    limit,
    access: await getAccess(id, user.id),
    canManage,
    accesses,
  }, { headers: NO_STORE })
}

export const GET = handleGet

const ISSUE_STATUS: Record<string, number> = { disabled: 403, no_rights: 403, limited: 403, not_eligible: 403, forbidden: 502, unreachable: 502 }

/**
 * Hands the caller a kubeconfig of its own, once: a ServiceAccount in the
 * cluster bound to what its ProxCenter rights give, and a token that expires.
 * Asks for both factors again (the password, when the account has one, and a
 * current authenticator code), and only when the cluster offers personal
 * accesses. The access before this one stops working.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  const user = await sessionUser()
  if (!user) return NextResponse.json({ error: 'session_required' }, { status: 403 })
  const auditBase = { action: 'create' as const, category: 'k8s' as const, resourceType: 'kubernetesUserAccess', resourceId: `${id}/${user.id}`, resourceName: user.email }
  const refuse = async (error: string, status: number) => {
    await audit({ ...auditBase, status: 'failure', details: { cluster: gate.cluster.name, error } })
    return NextResponse.json({ error }, { status, headers: NO_STORE })
  }
  if (!gate.cluster.userAccessEnabled) return refuse('disabled', 403)
  if (!user.totpEnabled) return refuse('two_factor_required', 403)
  const body = (await req.json().catch(() => null)) as { password?: unknown; totpCode?: unknown } | null
  if (!(await verifyReauthCredentials(user.id, user.password, body ?? {}))) return refuse('reauth_failed', 401)

  const cluster = await getClusterWithCredential(gate.tenantId, id)
  if (!cluster) return NextResponse.json({ error: 'Cluster not found' }, { status: 404 })
  const r = await issueUserAccess(gate.tenantId, cluster, user)
  if ('error' in r) return refuse(r.error, ISSUE_STATUS[r.error] ?? 502)
  await audit({ ...auditBase, status: 'success', details: { cluster: cluster.row.name, grants: r.grants, expiresAt: r.expiresAt } })
  // The body carries a credential: never in a browser or intermediary cache.
  return NextResponse.json({ kubeconfig: r.kubeconfig, name: cluster.row.name, expiresAt: r.expiresAt, grants: r.grants }, { status: 201, headers: NO_STORE })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesUserAccess', resourceParam: 'id' }, handlePost)

/**
 * Takes an access back: the caller's own, or with ?user= the one of another
 * user for an administrator of the cluster. Its ServiceAccount is deleted, the
 * token stops working at once; `pending` when the cluster did not answer (it
 * is then tried again, and the token expires on its own).
 */
async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  const user = await sessionUser()
  if (!user) return NextResponse.json({ error: 'session_required' }, { status: 403 })
  const target = new URL(req.url).searchParams.get('user') || user.id
  if (target !== user.id) {
    const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
    if (denied) return denied
  }
  const r = await revokeOne(id, target, target === user.id ? 'revoked by its user' : 'revoked by an administrator')
  if (r.checked === 0) return NextResponse.json({ error: 'no_access' }, { status: 404 })
  return NextResponse.json({ revoked: true, pending: r.failed > 0 })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesUserAccess', resourceParam: 'id' }, handleDelete)
