// POST /broker/v1/me/desktops/{desktopId}/power (roadmap#285): power on or
// reboot or hard-reset the portal user's own desktop. A desktop PVE finds
// stopped when asked to reboot is started; a stopped desktop asked to reset is
// a 409 desktop_off (nothing to reset, PVE is not called). Any other desktop is a bare 404.
import { setCachedGuestStatus } from '@/lib/cache/inventoryCache'
import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import { ensureDesktopAccess } from '@/lib/vdi/assign'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError, readBody } from '@/lib/vdi/broker/http'
import { PowerRequest } from '@/lib/vdi/broker/schemas'
import { logVdiFailure } from '@/lib/vdi/log'
import { readGuests } from '@/lib/vdi/reconcilerRuntime'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ desktopId: string }> }) {
  const res = await requireBrokerCall(req, { user: true, limit: 'power' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, principal, vdiUser } = res

  const desktop = await ensureDesktopAccess(principal, (await ctx.params).desktopId)
  if (!desktop) return brokerError('not_found', 404)
  const body = await readBody(req, PowerRequest)
  if (!body) return brokerError('invalid_input', 400)

  // The node comes from the inventory cache; the power state does not: the
  // cache lags behind a start made a moment ago.
  const guest = (await readGuests(desktop.pool.connectionId).catch(() => null))?.get(desktop.vmid)
  const node = guest?.node ?? desktop.node
  const conn = await getConnectionById(desktop.pool.connectionId)
  const post = (verb: 'start' | 'reboot' | 'reset') => pveFetch<string>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${desktop.vmid}/status/${verb}`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '',
  })

  // reset has no start fallback: a stopped desktop is told so, without calling PVE.
  if (body.action === 'reset' && guest?.status === 'stopped') return brokerError('desktop_off', 409)

  let action: 'start' | 'reboot' | 'reset' = body.action
  let upid: string | null
  try {
    try {
      upid = (await post(action)) ?? null
    } catch (e: unknown) {
      if (action === 'reset' && /not running/i.test(String((e as Error | undefined)?.message))) return brokerError('desktop_off', 409)
      if (action !== 'reboot' || !/not running/i.test(String((e as Error | undefined)?.message))) throw e
      action = 'start'
      upid = (await post('start')) ?? null
    }
  } catch (e: unknown) {
    logVdiFailure(`${action} of desktop ${desktop.id} (VMID ${desktop.vmid}) failed`, e)
    return brokerError('power_failed', 502)
  }
  // PVE accepted it: the next read of the desktop must not show the old state.
  setCachedGuestStatus(desktop.pool.connectionId, 'qemu', desktop.vmid, 'running')
  await auditVdiPortal({
    action: 'vdi.desktop.power', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name,
    details: { poolId: desktop.poolId, vmid: desktop.vmid, action, upid },
  }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.desktop.power of desktop ${desktop.id} not written`, e))
  return brokerData({ action, upid: upid === null ? null : String(upid).slice(0, 256) })
}
