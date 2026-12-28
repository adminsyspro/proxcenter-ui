// POST /broker/v1/me/sessions/{sessionId}/launch (roadmap#285): one more published
// application, in a session that the calling portal has open on a server. The answer is
// what the session starts: the alias, never the path. A session of another user or
// portal, ended or not on a server, and an application of another pool or without a
// right are a bare 404.
import { prisma } from '@/lib/db/prisma'
import { entitledApps, holds } from '@/lib/vdi/apps'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError, readBody } from '@/lib/vdi/broker/http'
import { LaunchRequest } from '@/lib/vdi/broker/schemas'
import { logVdiFailure } from '@/lib/vdi/log'
import { addSessionApp } from '@/lib/vdi/sessionState'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const res = await requireBrokerCall(req, { user: true, limit: 'launch' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, principal, vdiUser } = res

  const body = await readBody(req, LaunchRequest)
  if (!body) return brokerError('invalid_input', 400)
  const session = await prisma.vdiSession.findFirst({
    where: { id: (await ctx.params).sessionId, vdiUserId: vdiUser.id, portalId: call.portalId, protocol: 'rdp', endedAt: null },
    select: { id: true, desktopId: true, desktop: { select: { poolId: true, publishedApps: true } } },
  })
  // Only a pool of applications has any: a session on a desktop finds none.
  const app = session && (await entitledApps(principal)).find(a => a.id === body.appId && a.poolId === session.desktop.poolId)
  if (!app) return brokerError('not_found', 404)
  if (!holds(session.desktop, app)) return brokerError('app_not_ready', 409)

  // False: ended since.
  if (!(await addSessionApp(session, app.name))) return brokerError('not_found', 404)
  await auditVdiPortal({
    action: 'vdi.app.launch', resourceType: 'vdi_app', resourceId: app.id, resourceName: app.name,
    details: { sessionId: session.id, poolId: app.poolId, poolName: app.pool.name },
  }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.app.launch of session ${session.id} not written`, e))
  return brokerData({ app: { id: app.id, name: app.name }, program: `||${app.alias}` })
}
