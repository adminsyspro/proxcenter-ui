// POST /broker/v1/me/sessions/{sessionId}/credentials (roadmap#285): the
// account of the desktop behind an open RDP session, Windows or Linux, for the portal to give to
// its gateway. Once per session: the first call marks it, by a conditional
// update, and the next ones are a 409 credentials_used. A session of another
// user or portal, ended, not RDP, or whose desktop was released is a bare 404.
// This answer is the only place where the password leaves ProxCenter: it is
// not cached, and the audit row and the logs never hold it.
// In a pool with a domain the account is the user's own, and only the portal has
// its password. On a server of applications it is the one of the session, for as long as
// its place is theirs.
import type { z } from 'zod'

import { decryptSecret } from '@/lib/crypto/secret'
import { prisma } from '@/lib/db/prisma'
import { HELD_STATES } from '@/lib/vdi/assign'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'
import type { CredentialsResponse } from '@/lib/vdi/broker/schemas'
import { desktopSystem } from '@/lib/vdi/linuxGuest'
import { logVdiFailure } from '@/lib/vdi/log'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, vdiUser } = res

  const { sessionId } = await ctx.params
  const theirs = {
    id: sessionId, vdiUserId: vdiUser.id, portalId: call.portalId, protocol: 'rdp', endedAt: null,
    OR: [{ desktop: { assignedVdiUserId: vdiUser.id, state: { in: HELD_STATES } } }, { serverAccount: { placeAt: { not: null } } }],
  }
  const session = await prisma.vdiSession.findFirst({
    where: theirs,
    select: { credentialsReadAt: true, serverAccount: { select: { accountName: true } }, desktop: { select: { id: true, name: true, poolId: true, vmid: true, machineSid: true, windowsAccount: true, windowsPasswordEnc: true, pool: { select: { domain: { select: { dnsName: true, netbiosName: true } } } } } } },
  })
  if (!session) return brokerError('not_found', 404)
  if (session.credentialsReadAt) return brokerError('credentials_used', 409)
  const { desktop, serverAccount } = session

  // Before the session is marked: what cannot be read does not use it up.
  let account: z.input<typeof CredentialsResponse>['data']
  try {
    const { windowsPasswordEnc, pool: { domain } } = desktop
    const username = serverAccount ? serverAccount.accountName : desktop.windowsAccount
    if (!username) throw new Error('the desktop has no account')
    // An account of ours has a password on record, one of a domain never has.
    if (Boolean(domain) === Boolean(windowsPasswordEnc)) throw new Error('the account of the desktop is not of the kind of its pool')
    account = domain
      ? { kind: 'domain', username, domain: domain.dnsName, netbios: domain.netbiosName }
      : { kind: 'managed', username, password: decryptSecret(windowsPasswordEnc ?? '') }
  } catch (e: unknown) {
    logVdiFailure(`${desktopSystem(desktop.machineSid) === 'linux' ? 'Linux' : 'Windows'} account of desktop ${desktop.id} (VMID ${desktop.vmid}) unreadable`, e)
    return brokerError('windows_account_failed', 502)
  }

  const { count } = await prisma.vdiSession.updateMany({ where: { ...theirs, credentialsReadAt: null }, data: { credentialsReadAt: new Date() } })
  if (count !== 1) {
    // Another call was first, or the session has just ended.
    return (await prisma.vdiSession.count({ where: theirs })) ? brokerError('credentials_used', 409) : brokerError('not_found', 404)
  }

  await auditVdiPortal({
    action: 'vdi.session.credentials', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name,
    details: { sessionId, poolId: desktop.poolId, vmid: desktop.vmid },
  }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.session.credentials of desktop ${desktop.id} not written`, e))
  return brokerData(account, { 'Cache-Control': 'no-store' })
}
