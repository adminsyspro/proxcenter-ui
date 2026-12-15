// POST /broker/v1/me/sessions/{sessionId}/end (applications lot 1): the portal
// reports that a session it relayed has ended, and why. 204 also when the
// session was already ended (the first reason stays); a session of another
// VdiUser, an unknown one or one not relayed by a portal (novnc, spice) is a
// bare 404.
import { prisma } from '@/lib/db/prisma'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerError, readBody } from '@/lib/vdi/broker/http'
import { EndRequest } from '@/lib/vdi/broker/schemas'
import { endVdiSession, RELAYED_PROTOCOLS } from '@/lib/vdi/sessions'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, vdiUser } = res

  const body = await readBody(req, EndRequest)
  if (!body) return brokerError('invalid_input', 400)

  const { sessionId } = await ctx.params
  const session = await prisma.vdiSession.findFirst({ where: { id: sessionId, vdiUserId: vdiUser.id, protocol: { in: [...RELAYED_PROTOCOLS] } }, select: { id: true } })
  if (!session) return brokerError('not_found', 404)

  // False: already ended, which is not an error for the portal.
  await endVdiSession(session.id, body.reason, { call, vdiUser })
  return new Response(null, { status: 204 })
}
