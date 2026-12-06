// POST /broker/v1/me/sessions/{sessionId}/disconnect (roadmap#285): the portal
// user ends one of their open sessions (the "Disconnect" of any device). The
// console stream closes with 4409; the desktop stays on and assigned. A session
// of another VdiUser, unknown or already closed is a bare 404.
import { prisma } from '@/lib/db/prisma'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'
import { logVdiFailure } from '@/lib/vdi/log'
import { endVdiSession } from '@/lib/vdi/sessions'
import { closeVdiStreams } from '@/lib/vdi/streams'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, vdiUser } = res

  const { sessionId } = await ctx.params
  const session = await prisma.vdiSession.findFirst({
    where: { id: sessionId, vdiUserId: vdiUser.id, endedAt: null },
    include: { desktop: { select: { id: true, name: true, poolId: true, vmid: true } } },
  })
  if (!session) return brokerError('not_found', 404)

  // False: closed by someone else since the lookup, nothing left to do.
  if (!(await endVdiSession(session.id, 'disconnected', { call, vdiUser }))) return brokerError('not_found', 404)
  closeVdiStreams(session.id, 'disconnected')
  await auditVdiPortal({
    action: 'vdi.session.disconnect', resourceType: 'vdi_desktop', resourceId: session.desktop.id, resourceName: session.desktop.name,
    details: { sessionId: session.id, poolId: session.desktop.poolId, vmid: session.desktop.vmid, protocol: session.protocol },
  }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.session.disconnect of session ${session.id} not written`, e))
  return brokerData({ ok: true })
}
