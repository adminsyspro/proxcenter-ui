// POST /broker/v1/me/desktops/{desktopId}/power (roadmap#285): power on or
// reboot or hard-reset the portal user's own desktop, or sign its user out of
// it (logoff, through the QEMU guest agent: the desktop stays on and assigned,
// its open sessions end logged_off). A desktop its user cannot open (its card has
// no protocol) is not powered on either: 409 desktop_not_prepared, but for the
// logoff. A pool may not let its users restart theirs: 403 restart_forbidden. A desktop PVE finds stopped when
// asked to reboot is started; a stopped desktop asked to reset or to log off is a 409 desktop_off (nothing to act on,
// PVE is not called).
// Logoff on a desktop that is neither Windows nor a Linux one prepared for RDP
// (by what it was seen to run, else by its template) is a 409 logoff_unsupported,
// and 409 agent_unavailable when the guest agent does not answer. Any other desktop
// is a bare 404. Nothing is done to a VM Proxmox does not say is the desktop's:
// 502 power_failed.
import { setCachedGuestStatus } from '@/lib/cache/inventoryCache'
import { prisma } from '@/lib/db/prisma'
import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch } from '@/lib/proxmox/client'
import { canOpen, ensureDesktopAccess, isPrepared } from '@/lib/vdi/assign'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError, readBody } from '@/lib/vdi/broker/http'
import { PowerRequest } from '@/lib/vdi/broker/schemas'
import { inAgentTurn, ownVm } from '@/lib/vdi/desktopVm'
import { desktopSystem } from '@/lib/vdi/linuxGuest'
import { LogoffAgentUnavailable, logoffLinuxSession, logoffWindowsSessions } from '@/lib/vdi/logoff'
import { logVdiFailure } from '@/lib/vdi/log'
import { endVdiSession } from '@/lib/vdi/sessions'
import { askForDesktop } from '@/lib/vdi/sessionState'
import { templateOs } from '@/lib/vdi/templateOs'

export const runtime = 'nodejs'

// Whole logoff budget: 35 s, under the 40 s of the portal relay, so the
// user never sees a failure while the broker still signs out and ends sessions.
const LOGOFF_DEADLINE_MS = 35_000
/** The portal waits 10 s for the other actions: past this, none is sent to Proxmox. */
const POWER_DEADLINE_MS = 9_000

export async function POST(req: Request, ctx: { params: Promise<{ desktopId: string }> }) {
  const res = await requireBrokerCall(req, { user: true, limit: 'power' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, principal, vdiUser } = res

  const desktop = await ensureDesktopAccess(principal, (await ctx.params).desktopId)
  if (!desktop) return brokerError('not_found', 404)
  const body = await readBody(req, PowerRequest)
  if (!body) return brokerError('invalid_input', 400)
  if (body.action !== 'logoff' && !canOpen(desktop.pool, desktop)) return brokerError('desktop_not_prepared', 409)

  if ((body.action === 'reboot' || body.action === 'reset') && !desktop.pool.allowRestart) return brokerError('restart_forbidden', 403)

  const deadline = AbortSignal.timeout(body.action === 'logoff' ? LOGOFF_DEADLINE_MS : POWER_DEADLINE_MS)
  const signal = AbortSignal.any([req.signal, deadline])
  const conn = await getConnectionById(desktop.pool.connectionId)
  // Its power state is the one of this moment: the inventory lags behind a start made a moment ago.
  const vm = await ownVm(conn, desktop.pool.connectionId, desktop, signal)
  if (vm.own === false) return brokerError('power_failed', 502)
  const { node } = vm

  if (body.action === 'logoff') {
    // What the desktop itself was seen to run when it was prepared comes before what its template is now.
    const system = desktopSystem(desktop.machineSid)
    const linux = system === 'linux'
    // The whole branch (OS lookup + agent call) is bounded: past the deadline the
    // answer is agent_unavailable and the sessions stay open.
    const overDeadline = new Promise<never>((_, reject) => {
      const fire = () => reject(new LogoffAgentUnavailable(`logoff did not finish within ${LOGOFF_DEADLINE_MS / 1000} s`))
      if (deadline.aborted) fire()
      else deadline.addEventListener('abort', fire, { once: true })
    })
    overDeadline.catch(() => {})
    let loggedOff: number
    try {
      const supported = linux ? isPrepared(desktop) : (system ?? (await Promise.race([templateOs(desktop.pool, { retryFailed: true }), overDeadline])).type) === 'windows'
      if (!supported) return brokerError('logoff_unsupported', 409)
      if (vm.status === 'stopped') return brokerError('desktop_off', 409)
      loggedOff = await Promise.race([
        inAgentTurn(desktop.id, signal, () => (linux ? logoffLinuxSession : logoffWindowsSessions)({ conn, node, vmid: desktop.vmid }, signal)),
        overDeadline,
      ])
    } catch (e: unknown) {
      if (e instanceof LogoffAgentUnavailable) {
        logVdiFailure(`logoff of desktop ${desktop.id} (VMID ${desktop.vmid}): guest agent unavailable`, e)
        return brokerError('agent_unavailable', 409)
      }
      logVdiFailure(`logoff of desktop ${desktop.id} (VMID ${desktop.vmid}) failed`, e)
      return brokerError('power_failed', 502)
    }
    // The user is signed out: the sessions open on this desktop end logged_off.
    const open = await prisma.vdiSession.findMany({ where: { desktopId: desktop.id, endedAt: null }, select: { id: true } })
    for (const { id } of open) await endVdiSession(id, 'logged_off', { call, vdiUser })
    await auditVdiPortal({
      action: 'vdi.desktop.power', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name,
      details: { poolId: desktop.poolId, vmid: desktop.vmid, action: 'logoff', upid: null, loggedOff },
    }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.desktop.power of desktop ${desktop.id} not written`, e))
    return brokerData({ action: 'logoff' as const, upid: null })
  }

  const post = async (verb: 'start' | 'reboot' | 'reset') => {
    // The user has read a failure: nothing may happen to the desktop after it.
    signal.throwIfAborted()
    return pveFetch<string>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${desktop.vmid}/status/${verb}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '',
    })
  }

  // Its user wants it on: the rules of the pool do not turn it off meanwhile.
  await askForDesktop(desktop.id)
  // reset has no start fallback: a stopped desktop is told so.
  if (body.action === 'reset' && vm.status === 'stopped') return brokerError('desktop_off', 409)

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
