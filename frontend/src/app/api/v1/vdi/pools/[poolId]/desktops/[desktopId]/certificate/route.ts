// POST /api/v1/vdi/pools/{poolId}/desktops/{desktopId}/certificate
// (roadmap#285): the certificate a prepared desktop shows on RDP, when it is no
// longer the one stored (Windows renewed it, an admin replaced it).
// On Windows it is read from the RDP listener. On Linux it is read from the file
// of ProxCenter in the desktop, /etc/proxcenter-vdi/rdp.crt, which each opening
// copies for GNOME's server, restarted when it changed: one replaced there is
// what the next opening shows, and what is to accept before it.
//   { action: 'read' }          both fingerprints, the stored and the shown one.
//   { action: 'accept', seen }  stores `seen`, provided the desktop still shows
//                               it and nobody stored another one meanwhile.
// What the desktop shows is told by its guest agent, and its user may be an
// administrator in it: the comparison is the admin's to make. Accepting never
// makes a desktop that was not prepared look prepared.
import { NextResponse } from 'next/server'
import { z } from 'zod'

import { audit } from '@/lib/audit'
import { markAuditExplicit } from '@/lib/audit/scope'
import { withAudit } from '@/lib/audit/withAudit'
import { getConnectionById } from '@/lib/connections/getConnection'
import { prisma } from '@/lib/db/prisma'
import { runWithBackgroundTenant } from '@/lib/tenant/background'
import { HELD_STATES } from '@/lib/vdi/assign'
import { RdpTicketData } from '@/lib/vdi/broker/schemas'
import { inAgentTurn, ownVm } from '@/lib/vdi/desktopVm'
import { loadManagedPool, requireVdiManage, vdiCode, type VdiUser } from '@/lib/vdi/guard'
import { desktopSystem, linuxIdentity } from '@/lib/vdi/linuxGuest'
import { logVdiFailure } from '@/lib/vdi/log'
import { readIdentity } from '@/lib/vdi/windowsGuest'

export const runtime = 'nodejs'

/** Under the 60 s of the reverse proxy in front of ProxCenter. */
const DEADLINE_MS = 35_000

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('read') }),
  z.object({ action: z.literal('accept'), seen: RdpTicketData.shape.certFingerprint }),
])

type Ctx = { params: Promise<{ poolId: string; desktopId: string }> }

async function handlePost(req: Request, ctx: Ctx) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const { poolId, desktopId } = await ctx.params
  const user = access.user as VdiUser
  const { pool, denied } = await loadManagedPool(user, poolId)
  if (denied) return denied

  const parsed = bodySchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return vdiCode('invalid_input', 400)
  const body = parsed.data
  // Reading changes nothing: no row, where withAudit would write an acceptance.
  if (body.action === 'read') markAuditExplicit()

  const desktop = await prisma.vdiDesktop.findFirst({
    where: { id: desktopId, poolId: pool!.id },
    select: { id: true, name: true, vmid: true, node: true, state: true, prepStep: true, rdpCertFingerprint: true, machineSid: true },
  })
  if (!desktop) return vdiCode('not_found', 404)
  const current = desktop.rdpCertFingerprint
  const system = desktopSystem(desktop.machineSid)
  if (!current || !system || desktop.prepStep || !['ready', ...HELD_STATES].includes(desktop.state)) return vdiCode('desktop_not_prepared', 409)

  const shown = await runWithBackgroundTenant(pool!.tenantId, () => shownCertificate(pool!.connectionId, desktop, system === 'linux' ? linuxIdentity : readIdentity, AbortSignal.any([req.signal, AbortSignal.timeout(DEADLINE_MS)])))
  if (shown.ok === false) return vdiCode(shown.code, 409)
  const { seen } = shown
  if (body.action === 'read') return NextResponse.json({ data: { current, seen } })

  if (seen !== body.seen) return vdiCode('certificate_changed', 409)
  const { count } = await prisma.vdiDesktop.updateMany({ where: { id: desktop.id, rdpCertFingerprint: current, prepStep: null }, data: { rdpCertFingerprint: seen } })
  if (count !== 1) return vdiCode('certificate_changed', 409)
  await audit({
    action: 'vdi.desktop.certificate_accept', category: 'vdi', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name,
    details: { poolId: pool!.id, vmid: desktop.vmid, before: current, after: seen },
  })
  return NextResponse.json({ data: { current: seen, seen } })
}

async function shownCertificate(connectionId: string, desktop: { id: string; name: string; vmid: number; node: string }, identify: typeof readIdentity, signal: AbortSignal): Promise<{ ok: true; seen: string } | { ok: false; code: string }> {
  try {
    const conn = await getConnectionById(connectionId)
    const vm = await ownVm(conn, connectionId, desktop, signal)
    if (vm.own === false) return { ok: false, code: vm.foreign ? 'vm_missing' : 'agent_unavailable' }
    if (vm.status !== 'running') return { ok: false, code: 'desktop_off' }
    const identity = await inAgentTurn(desktop.id, signal, () => identify({ conn, node: vm.node, vmid: desktop.vmid }, signal))
    if (identity.status === 'ok') return { ok: true, seen: identity.certFingerprint }
    throw new Error(identity.status === 'pending' && identity.detail ? identity.detail : 'the guest agent does not answer')
  } catch (e: unknown) {
    logVdiFailure(`certificate of desktop ${desktop.id} (VMID ${desktop.vmid}) unreadable`, e)
    return { ok: false, code: 'agent_unavailable' }
  }
}

export const POST = withAudit({ category: 'vdi', action: 'vdi.desktop.certificate_accept', resourceType: 'vdi_desktop', resourceParam: 'desktopId' }, handlePost)
