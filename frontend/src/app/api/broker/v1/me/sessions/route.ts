// GET /broker/v1/me/sessions (roadmap#285): the open sessions of the calling
// VdiUser, whichever portal or device opened them, most recent first. One on a server
// of applications has the name of the pool: a portal never reads the name of a server.
import { prisma } from '@/lib/db/prisma'
import { isApps } from '@/lib/vdi/appsPool'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'

export const runtime = 'nodejs'

export async function GET(req: Request) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)

  const sessions = await prisma.vdiSession.findMany({
    where: { vdiUserId: res.vdiUser.id, endedAt: null },
    orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
    include: { desktop: { select: { id: true, name: true, pool: { select: { id: true, name: true, type: true } } } } },
  })
  return brokerData(sessions.map(({ desktop: { pool, ...desktop }, ...s }) => ({
    id: s.id,
    desktopId: desktop.id,
    desktopName: isApps(pool) ? pool.name : desktop.name,
    poolId: pool.id,
    poolName: pool.name,
    protocol: s.protocol,
    startedAt: s.startedAt.getTime(),
    clientIp: s.clientIp ?? '',
    ...(isApps(pool) && { apps: s.apps }),
  })))
}
