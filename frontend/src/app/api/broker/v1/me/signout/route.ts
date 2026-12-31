// POST /broker/v1/me/signout (roadmap#285): the browser session named by the usr
// claim was signed out of the portal. Every later call for it is a 401
// not_resolved (guard.ts), whichever instance of the portal makes it: a copy of
// the cookie is worth nothing any more. 204, also when it was signed out before.
import { prisma } from '@/lib/db/prisma'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerError } from '@/lib/vdi/broker/http'

export const runtime = 'nodejs'

/** No session of a portal lasts longer after its sign-in (12 h), with an hour for clocks that differ. */
const KEPT_MS = 13 * 3600_000

export async function POST(req: Request) {
  const res = await requireBrokerCall(req, { user: true, signedOut: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, vdiUser } = res
  const id = call.usr?.session
  if (!id) return brokerError('invalid_input', 400)

  const now = Date.now()
  await prisma.vdiSignedOutSession.createMany({ data: [{ id, vdiUserId: vdiUser.id, expiresAt: new Date(now + KEPT_MS) }], skipDuplicates: true })
  await prisma.vdiSignedOutSession.deleteMany({ where: { expiresAt: { lt: new Date(now) } } })
  return new Response(null, { status: 204 })
}
