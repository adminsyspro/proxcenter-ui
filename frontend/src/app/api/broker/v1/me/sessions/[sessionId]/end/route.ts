// POST /broker/v1/me/sessions/{sessionId}/end (applications lot 1): the portal
// reports that a session it relayed has ended, and why. 204 also when the
// session was already ended (the first reason stays); a session of another
// VdiUser or an unknown one is a bare 404. An account that a server of applications
// refused may have been put out of it: the next opening asks Windows again.
import { prisma } from '@/lib/db/prisma'
import { forgetAdmission } from '@/lib/vdi/appPlaces'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerError, readBody } from '@/lib/vdi/broker/http'
import { EndRequest } from '@/lib/vdi/broker/schemas'
import { endVdiSession } from '@/lib/vdi/sessions'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const res = await requireBrokerCall(req, { user: true, signedOut: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, vdiUser } = res

  const body = await readBody(req, EndRequest)
  if (!body) return brokerError('invalid_input', 400)

  const { sessionId } = await ctx.params
  const session = await prisma.vdiSession.findFirst({ where: { id: sessionId, vdiUserId: vdiUser.id }, select: { id: true, serverAccountId: true } })
  if (!session) return brokerError('not_found', 404)

  if (body.reason === 'auth_failed' && session.serverAccountId) await forgetAdmission(session.serverAccountId)
  // False: already ended, which is not an error for the portal.
  await endVdiSession(session.id, body.reason, { call, vdiUser })
  return new Response(null, { status: 204 })
}
