// GET /broker/v1/status (roadmap#285): what a portal checks before serving
// anyone, and every minute after. The only broker route that answers without
// a licence (licensed: false); no usr, empty ip and ua.
import { APP_VERSION } from '@/config/version'
import { prisma } from '@/lib/db/prisma'
import { brokerData } from '@/lib/vdi/broker/http'
import { isGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'

export const runtime = 'nodejs'

// Oldest portal this broker serves: raise it when a /broker/v1 change needs a
// newer portal. The portal refuses to serve below it.
const MIN_PORTAL_VERSION = '1.0.0'

export async function GET(req: Request) {
  const res = await requireBrokerCall(req, { user: false, allowUnlicensed: true })
  if (!isGranted(res)) return res.denied

  // Only the calling portal's own row: the portal id comes from the verified identity.
  const row = await prisma.vdiPortal.findUnique({ where: { id: res.call.portalId }, select: { loginMessage: true, supportText: true, supportUrl: true } })

  return brokerData({
    apiVersion: 1,
    minPortalVersion: MIN_PORTAL_VERSION,
    serverVersion: String(APP_VERSION).slice(0, 64),
    licensed: res.licensed,
    serverTime: Date.now(),
    portal: { loginMessage: row?.loginMessage ?? null, supportText: row?.supportText ?? null, supportUrl: row?.supportUrl ?? null },
  })
}
