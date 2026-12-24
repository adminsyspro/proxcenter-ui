// POST /broker/v1/audit (roadmap#285): what happened on the portal's own
// sign-in page, journaled by ProxCenter: a failed sign-in (no usr: nobody is
// signed in) or a sign-out. 30 events per minute per portal. The row lands in
// the tenant of the realm; a sign-out names the VdiUser of the usr claim. The
// body names a realm of its own, which the guard has not seen: a realm not
// attached to the portal is 403 realm_not_served here too.
import { prisma } from '@/lib/db/prisma'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError, readBody } from '@/lib/vdi/broker/http'
import { takeToken } from '@/lib/vdi/broker/rateLimit'
import { AuditRequest } from '@/lib/vdi/broker/schemas'
import { portalServesRealm } from '@/lib/vdi/portalRealms'

export const runtime = 'nodejs'

const PER_PORTAL = { capacity: 30, refillPerS: 30 / 60 }

export async function POST(req: Request) {
  const res = await requireBrokerCall(req, { user: false })
  if (!isGranted(res)) return res.denied
  const { call } = res

  const rate = takeToken(`audit:${call.portalId}`, PER_PORTAL)
  if (rate.ok === false) return brokerError('rate_limited', 429, { 'Retry-After': String(rate.retryAfterS) })

  const body = await readBody(req, AuditRequest)
  if (!body) return brokerError('invalid_input', 400)

  const realm = await prisma.vdiRealm.findUnique({ where: { id: body.realm }, select: { tenantId: true } })
  if (realm && !(await portalServesRealm(call.portalId, body.realm))) return brokerError('realm_not_served', 403)

  const vdiUser = call.usr
    ? await prisma.vdiUser.findUnique({ where: { realmId_subject: { realmId: call.usr.realm, subject: call.usr.sub } } })
    : null

  await auditVdiPortal({
    action: body.event === 'login_failed' ? 'vdi.portal.login_failed' : 'vdi.portal.logout',
    status: body.event === 'login_failed' ? 'failure' : 'success',
    resourceType: 'vdi_realm',
    resourceId: body.realm,
    tenantId: realm?.tenantId,
    details: { realm: body.realm, sub: body.sub ?? null, email: body.email ?? null, reason: body.reason ?? null },
  }, call, vdiUser)
  return brokerData({ ok: true })
}
