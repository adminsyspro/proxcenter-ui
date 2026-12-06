// GET /broker/v1/me/sessions (roadmap#285): the open sessions of the calling
// VdiUser, whichever portal or device opened them, most recent first.
import { prisma } from '@/lib/db/prisma'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'

export const runtime = 'nodejs'

export async function GET(req: Request) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)

  const sessions = await prisma.vdiSession.findMany({
    where: { vdiUserId: res.vdiUser.id, endedAt: null },
    orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
    include: { desktop: { select: { id: true, name: true, pool: { select: { id: true, name: true } } } } },
  })
  return brokerData(sessions.map(s => ({
    id: s.id,
    desktopId: s.desktop.id,
    desktopName: s.desktop.name,
    poolId: s.desktop.pool.id,
    poolName: s.desktop.pool.name,
    protocol: s.protocol,
    startedAt: s.startedAt.getTime(),
    clientIp: s.clientIp ?? '',
  })))
}
