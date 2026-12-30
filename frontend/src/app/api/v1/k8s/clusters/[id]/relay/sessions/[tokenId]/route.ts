export const runtime = 'nodejs'

import { NextResponse } from 'next/server'
import { getPrincipal } from '@/lib/auth/principal'
import { prisma } from '@/lib/db/prisma'
import { revokeRelayTokens } from '@/lib/k8s/relay/tokens'
import { audit } from '@/lib/audit'
import { withAudit } from '@/lib/audit/withAudit'
import { requireRelayAdmin } from '../../access'

type Ctx = { params: Promise<{ id: string; tokenId: string }> }

/**
 * Ends one session of the cluster's kubectl relay: its token is taken back,
 * the calls it holds open end at once on every orchestrator. The sessions
 * view names who did it.
 */
async function handleDelete(_req: Request, ctx: Ctx) {
  const { id, tokenId } = await ctx.params
  const gate = await requireRelayAdmin(id)
  if (!gate.ok) return gate.response
  const r = await getPrincipal()
  const principal = r.ok ? r.principal : null
  const by = principal?.userId
    ? (await prisma.user.findUnique({ where: { id: principal.userId }, select: { email: true } }))?.email ?? principal.userId
    : null
  const token = await prisma.kubernetesRelayToken.findFirst({ where: { id: tokenId, clusterId: id, tenantId: gate.tenantId }, select: { userEmail: true } })
  if (!token) return NextResponse.json({ error: 'no_token' }, { status: 404 })
  const done = await revokeRelayTokens({ id: tokenId, clusterId: id, tenantId: gate.tenantId }, 'revoked by an administrator', by)
  if (done.revoked === 0) return NextResponse.json({ error: 'not_active' }, { status: 409 })
  await audit({
    action: 'delete', category: 'k8s', resourceType: 'kubernetesRelayToken', resourceId: `${id}/${tokenId}`, resourceName: token.userEmail,
    status: 'success', details: { cluster: gate.cluster.name, callsEnded: done.callsEnded },
  })
  return NextResponse.json({ revoked: true, callsEnded: done.callsEnded })
}

export const DELETE = withAudit({ category: 'k8s', resourceType: 'kubernetesRelayToken', resourceParam: 'id' }, handleDelete)
