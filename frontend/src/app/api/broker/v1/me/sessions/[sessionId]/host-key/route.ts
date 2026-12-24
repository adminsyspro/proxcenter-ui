// POST /broker/v1/me/sessions/{sessionId}/host-key (applications lot 1): the
// portal saw the SSH host key of the desktop on a first connection; the broker
// pins its fingerprint on the desktop. The pin is never replaced: another
// fingerprint is 409 host_key_pinned and a warning in the audit. A fingerprint
// another desktop of the pool has pinned too (clones of a template that kept
// its host keys) is pinned all the same, with a warning in the audit. A
// session of another VdiUser, unknown, ended or not ssh is a bare 404.
import { prisma } from '@/lib/db/prisma'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerError, readBody } from '@/lib/vdi/broker/http'
import { HostKeyRequest } from '@/lib/vdi/broker/schemas'
import { logVdiFailure } from '@/lib/vdi/log'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, vdiUser } = res

  const body = await readBody(req, HostKeyRequest)
  if (!body) return brokerError('invalid_input', 400)

  const { sessionId } = await ctx.params
  const session = await prisma.vdiSession.findFirst({
    where: { id: sessionId, vdiUserId: vdiUser.id, endedAt: null, protocol: 'ssh' },
    include: { desktop: { select: { id: true, name: true, poolId: true } } },
  })
  if (!session) return brokerError('not_found', 404)
  const { desktop } = session
  const { fingerprint } = body

  // Only a desktop without a pin takes one: two portals racing keep the first.
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: desktop.id, sshHostKey: null }, data: { sshHostKey: fingerprint, sshHostKeySource: 'first_use' } })
  const entry = { resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name }
  if (count > 0) {
    await auditVdiPortal({ ...entry, action: 'vdi.desktop.host_key_pin', details: { desktopId: desktop.id, poolId: desktop.poolId, sessionId, fingerprint } }, call, vdiUser)
      .catch(e => logVdiFailure(`audit vdi.desktop.host_key_pin of desktop ${desktop.id} not written`, e))
    // Clones of a template that kept its host keys share them: the pin cannot
    // tell them apart. Refusing would lock out every clone, so the pin stays
    // and the audit says so.
    const other = await prisma.vdiDesktop.findFirst({ where: { poolId: desktop.poolId, id: { not: desktop.id }, sshHostKey: fingerprint }, select: { id: true }, orderBy: { id: 'asc' } })
    if (other) {
      await auditVdiPortal({ ...entry, action: 'vdi.desktop.host_key_shared', status: 'warning', details: { desktopId: desktop.id, otherDesktopId: other.id, poolId: desktop.poolId, sessionId, fingerprint } }, call, vdiUser)
        .catch(e => logVdiFailure(`audit vdi.desktop.host_key_shared of desktop ${desktop.id} not written`, e))
    }
    return new Response(null, { status: 204 })
  }

  const pinned = (await prisma.vdiDesktop.findUnique({ where: { id: desktop.id }, select: { sshHostKey: true } }))?.sshHostKey
  if (pinned === fingerprint) return new Response(null, { status: 204 })
  await auditVdiPortal({ ...entry, action: 'vdi.desktop.host_key_mismatch', status: 'warning', details: { desktopId: desktop.id, poolId: desktop.poolId, sessionId, fingerprint, pinned } }, call, vdiUser)
    .catch(e => logVdiFailure(`audit vdi.desktop.host_key_mismatch of desktop ${desktop.id} not written`, e))
  return brokerError('host_key_pinned', 409)
}
