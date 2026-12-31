// POST /broker/v1/me/resolve (roadmap#285): a portal signed a user in. The
// identity is the usr claim (realm, sub), never the email; the body carries
// the IdP profile. The VdiUser is created or refreshed (email, name, groups,
// last sign-in) only when it is entitled to a desktop or an application of the
// realm's tenant: otherwise 403 not_entitled, which creates nobody. Of somebody
// known, only the groups are then written: their other portal sessions, and their
// account on the servers of applications, go by them.
import { prisma } from '@/lib/db/prisma'
import { entitledApps } from '@/lib/vdi/apps'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError, readBody } from '@/lib/vdi/broker/http'
import { MAX_GROUPS, ResolveRequest } from '@/lib/vdi/broker/schemas'
import { entitledPools } from '@/lib/vdi/entitlements'
import { logVdiFailure } from '@/lib/vdi/log'
import { journalName } from '@/lib/vdi/principal'

export const runtime = 'nodejs'

/** Trimmed, distinct, the first 500 (the portal sends them so already). */
function cleanGroups(groups: string[]): string[] {
  return [...new Set(groups.map(g => g.trim()).filter(g => g.length > 0))].slice(0, MAX_GROUPS)
}

export async function POST(req: Request) {
  const res = await requireBrokerCall(req, { user: false })
  if (!isGranted(res)) return res.denied
  const { call } = res
  if (!call.usr) return brokerError('not_resolved', 401)

  const realm = await prisma.vdiRealm.findUnique({ where: { id: call.usr.realm }, select: { id: true, tenantId: true, enabled: true } })
  if (!realm) return brokerError('not_resolved', 401)
  if (!realm.enabled) return brokerError('user_disabled', 403)
  const known = await prisma.vdiUser.findUnique({ where: { realmId_subject: { realmId: realm.id, subject: call.usr.sub } } })
  if (known?.disabled) return brokerError('user_disabled', 403)

  const body = await readBody(req, ResolveRequest)
  if (!body) return brokerError('invalid_input', 400)
  const groups = cleanGroups(body.groups)

  const vdiUserId = known?.id ?? crypto.randomUUID()
  const principal = { vdiUserId, tenantId: realm.tenantId, realmId: realm.id, groups }
  const [desktopPools, apps] = await Promise.all([entitledPools(principal), entitledApps(principal)])
  const pools = desktopPools.length + new Set(apps.map(a => a.poolId)).size
  if (pools === 0) {
    // Those of the body, not none: it may only be that a pool is paused.
    if (known && groups.length > 0) await prisma.vdiUser.updateMany({ where: { id: known.id }, data: { groups } })
    if (known && groups.length === 0) {
      const { count } = await prisma.vdiUser.updateMany({ where: { id: known.id, groups: { isEmpty: false } }, data: { groups } })
      // Somebody who left them all, or a portal that is no longer given the groups: nothing else tells.
      if (count === 1) {
        logVdiFailure(`groups of user ${known.id} (realm ${realm.id}) emptied by a refused sign-in through portal ${call.portalId}`, `${known.groups.length} before, 0 after`)
      }
    }
    return brokerError('not_entitled', 403)
  }

  const profile = { email: body.email, emailVerified: body.emailVerified === undefined ? false : body.emailVerified, displayName: body.name || null, groups, lastLoginAt: new Date() }
  const vdiUser = await prisma.vdiUser.upsert({
    where: { realmId_subject: { realmId: realm.id, subject: call.usr.sub } },
    create: { id: vdiUserId, realmId: realm.id, tenantId: realm.tenantId, subject: call.usr.sub, ...profile },
    update: profile,
  })

  await auditVdiPortal({ action: 'vdi.portal.login', resourceType: 'vdi_user', resourceId: vdiUser.id, resourceName: journalName(vdiUser), details: { entitledPools: pools } }, call, vdiUser)
  return brokerData({ vdiUserId: vdiUser.id, tenantId: vdiUser.tenantId, entitledPools: pools })
}
