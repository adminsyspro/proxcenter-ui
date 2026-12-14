export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { PERMISSIONS } from '@/lib/rbac'
import { verifyReauthCredentials } from '@/lib/auth/totp-admin'
import { requireK8sClusterPermission } from '@/lib/k8s/requireK8sPermission'
import { requireK8sViewCluster } from '@/lib/k8s/requireK8sViewCluster'
import { kubectlSessionUser } from '@/lib/k8s/userAccess/sessionUser'
import { getLimit, userGrants } from '@/lib/k8s/userAccess/service'
import { grantsEmpty } from '@/lib/k8s/userAccess/plan'
import { getRelayToken, issueRelayToken, listRelayTokens, revokeRelayTokens } from '@/lib/k8s/relay/tokens'
import { buildRelayKubeconfig, relayOrigin } from '@/lib/k8s/relay/kubeconfig'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'

type Ctx = { params: Promise<{ id: string }> }

const NO_STORE = { 'Cache-Control': 'no-store' }

/**
 * The caller's access to the cluster through ProxCenter's kubectl relay:
 * whether the cluster offers it, what its rights give, the token it holds.
 * An administrator of the cluster also reads every live token.
 */
async function handleGet(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  const user = await kubectlSessionUser()
  if (!user) return NextResponse.json({ error: 'session_required' }, { status: 403 })
  const canManage = (await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)) === null
  const [grants, limit, token, tokens] = await Promise.all([
    userGrants(user.id, gate.tenantId, id),
    getLimit(id, user.id),
    getRelayToken(id, user.id),
    canManage ? listRelayTokens(id) : Promise.resolve(null),
  ])
  return NextResponse.json({
    enabled: !!gate.cluster.relayEnabled,
    ttlHours: gate.cluster.relayTtlHours,
    retentionDays: gate.cluster.relayRetentionDays,
    https: relayOrigin() !== null,
    twoFactor: user.totpEnabled,
    passwordRequired: !!user.password,
    grants,
    limit,
    token,
    canManage,
    tokens,
  }, { headers: NO_STORE })
}

export const GET = handleGet

/**
 * Hands the caller a token for the relay and its kubeconfig, once. Asks for
 * both factors again; the token the caller held for this cluster stops
 * working. Nothing is written in the cluster: its rights are read again at
 * every call.
 */
async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  const user = await kubectlSessionUser()
  if (!user) return NextResponse.json({ error: 'session_required' }, { status: 403 })
  const auditBase = { action: 'create' as const, category: 'k8s' as const, resourceType: 'kubernetesRelayToken', resourceId: `${id}/${user.id}`, resourceName: user.email }
  const refuse = async (error: string, status: number) => {
    await audit({ ...auditBase, status: 'failure', details: { cluster: gate.cluster.name, error } })
    return NextResponse.json({ error }, { status, headers: NO_STORE })
  }
  if (!gate.cluster.relayEnabled) return refuse('disabled', 403)
  const origin = relayOrigin()
  if (!origin) return refuse('https_required', 409)
  if (!user.totpEnabled) return refuse('two_factor_required', 403)
  const body = (await req.json().catch(() => null)) as { password?: unknown; totpCode?: unknown } | null
  if (!(await verifyReauthCredentials(user.id, user.password, body ?? {}))) return refuse('reauth_failed', 401)
  if ((await getLimit(id, user.id)) === 'none') return refuse('limited', 403)
  if (grantsEmpty(await userGrants(user.id, gate.tenantId, id))) return refuse('no_rights', 403)

  const token = await issueRelayToken({ tenantId: gate.tenantId, clusterId: id, userId: user.id, userEmail: user.email, ttlHours: gate.cluster.relayTtlHours })
  const kubeconfig = await buildRelayKubeconfig({ origin, clusterId: id, clusterName: gate.cluster.name, token: token.secret })
  await audit({ ...auditBase, status: 'success', details: { cluster: gate.cluster.name, prefix: token.prefix, expiresAt: token.expiresAt.toISOString() } })
  // The body carries a credential: never in a browser or intermediary cache.
  return NextResponse.json({ kubeconfig, name: gate.cluster.name, expiresAt: token.expiresAt.toISOString() }, { status: 201, headers: NO_STORE })
}

export const POST = withAudit({ category: 'k8s', resourceType: 'kubernetesRelayToken', resourceParam: 'id' }, handlePost)

/**
 * Takes a token back: the caller's own, or with ?user= the one of another
 * user for an administrator of the cluster. Its open calls (a watch, an
 * exec) end at once.
 */
async function handleDelete(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const gate = await requireK8sViewCluster(id, { projects: true })
  if (!gate.ok) return gate.response
  const user = await kubectlSessionUser()
  if (!user) return NextResponse.json({ error: 'session_required' }, { status: 403 })
  const target = new URL(req.url).searchParams.get('user') || user.id
  if (target !== user.id) {
    const denied = await requireK8sClusterPermission(PERMISSIONS.K8S_MANAGE, id)
    if (denied) return denied
  }
  const r = await revokeRelayTokens({ clusterId: id, tenantId: gate.tenantId, userId: target }, target === user.id ? 'revoked by its user' : 'revoked by an administrator', user.email)
  if (r.revoked === 0) return NextResponse.json({ error: 'no_token' }, { status: 404 })
  await audit({
    action: 'delete', category: 'k8s', resourceType: 'kubernetesRelayToken', resourceId: `${id}/${target}`, status: 'success',
    details: { cluster: gate.cluster.name, callsEnded: r.callsEnded },
  })
  return NextResponse.json({ revoked: true, callsEnded: r.callsEnded })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesRelayToken', resourceParam: 'id' }, handleDelete)
