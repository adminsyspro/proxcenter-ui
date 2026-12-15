// POST /broker/v1/me/sessions/{sessionId}/heartbeat (applications lot 1): the
// portal that relays an ssh (or rdp) session says it is alive, every 30 s. The
// reconciler ends the session after 90 s without one. A session of another
// VdiUser, unknown, not relayed by a portal (novnc, spice) or ended for any
// reason but a takeover is a bare 404, so a heartbeat never tells whether a
// session exists.
import { prisma } from '@/lib/db/prisma'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerError } from '@/lib/vdi/broker/http'
import { RELAYED_PROTOCOLS } from '@/lib/vdi/sessions'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { vdiUser } = res

  const { sessionId } = await ctx.params
  const { count } = await prisma.vdiSession.updateMany({ where: { id: sessionId, vdiUserId: vdiUser.id, protocol: { in: [...RELAYED_PROTOCOLS] }, endedAt: null }, data: { lastSeenAt: new Date() } })
  if (count > 0) return new Response(null, { status: 204 })

  const ended = await prisma.vdiSession.findFirst({ where: { id: sessionId, vdiUserId: vdiUser.id, protocol: { in: [...RELAYED_PROTOCOLS] }, closeReason: 'replaced' }, select: { id: true } })
  return ended ? brokerError('session_elsewhere', 409) : brokerError('not_found', 404)
}
