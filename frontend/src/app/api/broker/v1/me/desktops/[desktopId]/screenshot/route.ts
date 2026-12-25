// GET /broker/v1/me/desktops/{desktopId}/screenshot (roadmap#285): live
// preview of the portal user's own desktop, through the inventory screenshot
// path (5 s server cache). Order: guard, ownership (bare 404), no_display for a
// pool that offers RDP (its users are not on the VM's own display), one capture
// per (user, desktop) every 10 s, stopped, fresh cached frame, in_session (no
// capture while a session is open: the user sees the console already), then
// the node budget (one capture at a time per node, else busy + Retry-After), then
// the proof that the VMID is still the desktop's, for a cached frame too: it may
// be one of the VM that took the VMID.
// The node a moved VM was found on never leaves the server.
import { getConnectionById } from '@/lib/connections/getConnection'
import { captureGuestScreenshot, hasFreshScreenshot } from '@/lib/console/screenshot'
import { prisma } from '@/lib/db/prisma'
import { ensureDesktopAccess } from '@/lib/vdi/assign'
import { isUserGranted, requireBrokerCall, SCREENSHOT_RULE } from '@/lib/vdi/broker/guard'
import { brokerError } from '@/lib/vdi/broker/http'
import { acquirePreviewSlot } from '@/lib/vdi/broker/previewBudget'
import { refundToken, takeToken } from '@/lib/vdi/broker/rateLimit'
import { SCREENSHOT_REASONS } from '@/lib/vdi/broker/schemas'
import { ownVm } from '@/lib/vdi/desktopVm'
import { readGuests } from '@/lib/vdi/reconcilerRuntime'

export const runtime = 'nodejs'

type Reason = (typeof SCREENSHOT_REASONS)[number]

function unavailable(reason: Reason): Response {
  return Response.json({ data: null, reason })
}

function busy(retryAfterS: number): Response {
  return Response.json({ data: null, reason: 'busy' }, { headers: { 'Retry-After': String(retryAfterS) } })
}

export async function GET(req: Request, ctx: { params: Promise<{ desktopId: string }> }) {
  const { desktopId } = await ctx.params
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)

  const desktop = await ensureDesktopAccess(res.principal, desktopId)
  if (!desktop) return brokerError('not_found', 404)

  // What an RDP user sees is not on the VM's own display.
  if (desktop.pool.protocols.includes('rdp')) return unavailable('no_display')

  // After the ownership check: someone else's desktop id never spends this bucket.
  const rateKey = `screenshot:${res.principal.vdiUserId}:${desktop.id}`
  const rate = takeToken(rateKey, SCREENSHOT_RULE)
  if (rate.ok === false) return brokerError('rate_limited', 429, { 'Retry-After': String(rate.retryAfterS) })

  const connectionId = desktop.pool.connectionId
  const guest = (await readGuests(connectionId).catch(() => null))?.get(desktop.vmid)
  if (guest && guest.status !== 'running') return unavailable('stopped')
  const node = guest?.node ?? desktop.node
  const vmid = String(desktop.vmid)

  const fresh = hasFreshScreenshot(connectionId, node, vmid)
  if (!fresh) {
    if (await prisma.vdiSession.count({ where: { desktopId: desktop.id, endedAt: null } })) return unavailable('in_session')
  }
  let release: (() => void) | null = null
  if (!fresh) {
    const slot = acquirePreviewSlot(connectionId, node, Date.now())
    if (slot.ok === false) {
      // Nothing was captured: the retry after Retry-After must not meet the 10 s limit.
      refundToken(rateKey, SCREENSHOT_RULE)
      return busy(slot.retryAfterS)
    }
    release = slot.release
  }
  try {
    const conn = await getConnectionById(connectionId)
    const vm = await ownVm(conn, connectionId, desktop, req.signal)
    if (vm.own === false) return unavailable('error')
    if (vm.status !== 'running') return unavailable('stopped')
    const result = await captureGuestScreenshot({
      conn,
      connectionId,
      // The VM may have moved since the inventory; a cached frame is kept under the node it names.
      node: fresh ? node : vm.node,
      vmid,
      // The desktop is the caller's wherever it runs.
      mayUseNode: async () => true,
    })
    if (result.kind === 'json') {
      const reason = String(result.body.reason)
      return unavailable((SCREENSHOT_REASONS as readonly string[]).includes(reason) ? (reason as Reason) : 'error')
    }
    return new Response(new Uint8Array(result.jpeg), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } })
  } finally {
    if (release) release()
  }
}
