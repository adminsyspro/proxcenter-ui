// POST /broker/v1/me/pools/{poolId}/connect (roadmap#285): a console ticket
// on the portal user's desktop of a pool. The first connection assigns a
// ready desktop for good, a stopped desktop is powered on (bounded, 30 s),
// then a noVNC or SPICE session opens through the console path with the
// VdiSession id ws-proxy reports the end of. For ssh the portal dials the
// desktop itself: it is given the address the guest agent reports, only when
// that address is inside the pool's networks and not of the infrastructure.
//
// One console per desktop, like Horizon: before opening, every other open
// session of the desktop is ended `replaced` and its streams closed (4409),
// whichever device or portal holds it (for ssh on a running desktop, only once
// its address is known). takeover: false (a console
// reconnecting on its own) does not steal: 409 session_elsewhere while
// another session is open. replaces names the session the reconnecting
// console held: it is the caller's to close and never counts as elsewhere.
//
// Starting a desktop and waiting for its address take time: the realm may be
// detached from the portal meanwhile, long after the guard read the link. It is
// read again before the takeover, once the session exists (from there on, a
// detach finds the session and ends it) and just before the ticket.
//
// PVE cost: one ticket call, plus one start task when the desktop is off.
import { setCachedGuestStatus } from '@/lib/cache/inventoryCache'
import { getConnectionById } from '@/lib/connections/getConnection'
import { openSpiceSession, openVncSession } from '@/lib/console/open'
import { prisma } from '@/lib/db/prisma'
import { pveFetch } from '@/lib/proxmox/client'
import { waitForTask } from '@/lib/proxmox/tasks'
import { assignDesktop } from '@/lib/vdi/assign'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError, readBody } from '@/lib/vdi/broker/http'
import { ConnectRequest } from '@/lib/vdi/broker/schemas'
import { _impl as addressClock, type AddressResult, waitForDesktopAddress } from '@/lib/vdi/desktopAddress'
import { entitledPools } from '@/lib/vdi/entitlements'
import { logVdiFailure } from '@/lib/vdi/log'
import { portalServesRealm, REALM_DETACHED } from '@/lib/vdi/portalRealms'
import { readGuests } from '@/lib/vdi/reconcilerRuntime'
import { endVdiSession, startVdiSession, type VdiSessionActor } from '@/lib/vdi/sessions'
import { closeVdiStreams } from '@/lib/vdi/streams'

export const runtime = 'nodejs'

// Bounded well under the 60 s of the reverse proxy in front of ProxCenter.
const START_TIMEOUT_MS = 30_000
// What the console store keeps a SPICE ticket for (lib/console/session).
const SPICE_TICKET_MS = 30_000
// How long the portal has to dial the SSH address it was given.
const SSH_TICKET_MS = 30_000

export async function POST(req: Request, ctx: { params: Promise<{ poolId: string }> }) {
  const routeStart = addressClock.now()
  const res = await requireBrokerCall(req, { user: true, limit: 'connect' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, principal, vdiUser } = res
  const actor: VdiSessionActor = { call, vdiUser }
  const { poolId } = await ctx.params

  const pool = (await entitledPools(principal)).find(p => p.id === poolId)
  if (!pool) return brokerError('not_found', 404)
  const body = await readBody(req, ConnectRequest)
  if (!body) return brokerError('invalid_input', 400)
  const { protocol, start, takeover, replaces } = body
  if (!pool.protocols.includes(protocol)) return brokerError('protocol_not_allowed', 400)
  // A pool that offered ssh before networks were required: no address of its desktops may be dialed.
  if (protocol === 'ssh' && pool.desktopNetworks.length === 0) return brokerError('pool_networks_missing', 409)

  const assigned = await assignDesktop(principal, pool.id)
  if (assigned.ok === false) {
    return assigned.reason === 'not_entitled' ? brokerError('not_found', 404) : brokerError(assigned.reason, 409)
  }
  const desktop = assigned.desktop
  if (assigned.fresh) {
    await auditVdiPortal({ action: 'vdi.desktop.assign', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name, details: { poolId: pool.id, vmid: desktop.vmid } }, call, vdiUser)
      .catch(e => logVdiFailure(`audit vdi.desktop.assign of desktop ${desktop.id} not written`, e))
  }

  // The other consoles of the desktop. `replaces` counts only when it is an
  // open session of this desktop and of the caller; anything else is ignored
  // without a word (no existence leak).
  const open = await prisma.vdiSession.findMany({ where: { desktopId: desktop.id, endedAt: null }, select: { id: true, vdiUserId: true } })
  const replaced = replaces ? open.find(s => s.id === replaces && s.vdiUserId === vdiUser.id) : undefined
  const elsewhere = open.filter(s => s !== replaced)
  if (!takeover && elsewhere.length > 0) return brokerError('session_elsewhere', 409)

  const conn = await getConnectionById(pool.connectionId)
  const guest = (await readGuests(pool.connectionId).catch(() => null))?.get(desktop.vmid)
  const node = guest?.node ?? desktop.node
  if (node !== desktop.node) await prisma.vdiDesktop.update({ where: { id: desktop.id }, data: { node } })

  let startedNow = false
  let wasRunning = guest?.status === 'running'
  if (guest?.status !== 'running') {
    // start: false is a console reconnecting: a desktop shut down from inside stays off.
    if (!start) return brokerError('desktop_off', 409)
    startedNow = true
    try {
      const upid = await pveFetch<string>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${desktop.vmid}/status/start`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '',
      })
      if (upid) await waitForTask(conn, node, String(upid), { timeoutMs: START_TIMEOUT_MS })
    } catch (e: unknown) {
      // Already running (a stale cache) is fine; anything else stops here.
      if (!/already running/i.test(String((e as Error | undefined)?.message))) {
        logVdiFailure(`start of desktop ${desktop.id} (VMID ${desktop.vmid}) failed`, e)
        return brokerError('desktop_start_failed', 502)
      }
      wasRunning = true
    }
    // Started (or already running): the next read must not show the cached stop.
    setCachedGuestStatus(pool.connectionId, 'qemu', desktop.vmid, 'running')
  }

  // ssh on a desktop that was already running: its address is read before
  // anything is taken over, so a desktop whose agent is down, or whose address
  // is refused, ends no one's session. A desktop just started is read after.
  // The bounded wait follows any start asked for, also one PVE answered with
  // "already running": the desktop may have been started a moment ago.
  const readAddress = () => waitForDesktopAddress(conn, node, desktop.vmid, { justStarted: startedNow, routeStart, tenantId: pool.tenantId, networks: pool.desktopNetworks, signal: req.signal })
  let found: AddressResult = { address: null, refused: [] }
  if (protocol === 'ssh' && wasRunning) found = await readAddress()
  const unavailable = protocol === 'ssh' && wasRunning && ('refused' in found || req.signal.aborted)

  const served = () => portalServesRealm(call.portalId, vdiUser.realmId)
  if (!(await served())) return brokerError('realm_not_served', 403)

  // Take the desktop over: end the others first, then close their streams.
  if (!unavailable) {
    for (const s of open) {
      await endVdiSession(s.id, 'replaced', actor)
      closeVdiStreams(s.id, 'replaced')
    }
  }

  const session = await startVdiSession({ desktopId: desktop.id, vdiUserId: vdiUser.id, portalId: call.portalId, protocol, clientIp: call.ip || null }, actor)
  const notServed = async () => {
    // False when the detach saw the session and ended it first.
    await endVdiSession(session.id, 'disconnected', actor, REALM_DETACHED)
    return brokerError('realm_not_served', 403)
  }
  try {
    if (!(await served())) return await notServed()
    if (protocol === 'ssh') {
      // The portal dials the desktop itself: only say where.
      if (!wasRunning) found = await readAddress()
      if ('refused' in found || req.signal.aborted) {
        // The client left (closed) or no address to dial in time (unreachable): no session stays open.
        await endVdiSession(session.id, req.signal.aborted ? 'closed' : 'unreachable', actor)
        if (req.signal.aborted || !('refused' in found) || found.refused.length === 0) return brokerError('desktop_unavailable', 409)
        // The addresses and networks go to the audit only, and never why one was refused: a tenant reads it too.
        await auditVdiPortal({
          action: 'vdi.desktop.address_refused', status: 'warning', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name,
          details: { desktopId: desktop.id, poolId: pool.id, sessionId: session.id, addresses: found.refused, networks: pool.desktopNetworks },
        }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.desktop.address_refused of desktop ${desktop.id} not written`, e))
        return brokerError('address_not_in_pool_networks', 409)
      }
      if (!(await served())) return await notServed()
      return brokerData({
        protocol: 'ssh' as const,
        vdiSessionId: session.id,
        host: found.address,
        port: pool.sshPort,
        hostKey: desktop.sshHostKey,
        expiresAt: Date.now() + SSH_TICKET_MS,
        desktop: { id: desktop.id, name: desktop.name },
      })
    }
    const vmid = String(desktop.vmid)
    if (protocol === 'spice') {
      const expiresAt = Date.now() + SPICE_TICKET_MS
      const opened = await openSpiceSession(conn, { node, vmid, vdiSessionId: session.id })
      if (!(await served())) return await notServed()
      return brokerData(ticket('spice', opened.sessionId, session.id, opened.password, expiresAt, desktop))
    }
    const opened = await openVncSession(conn, { node, type: 'qemu', vmid, vdiSessionId: session.id })
    if (!(await served())) return await notServed()
    return brokerData(ticket('novnc', opened.sessionId, session.id, opened.password, opened.expiresAt, desktop))
  } catch (e: unknown) {
    logVdiFailure(`${protocol} console of desktop ${desktop.id} (VMID ${desktop.vmid}) could not open`, e)
    await endVdiSession(session.id, 'upstream_error', actor)
    return brokerError('console_unavailable', 502)
  }
}

function ticket(protocol: 'novnc' | 'spice', sessionId: string, vdiSessionId: string, password: string, expiresAt: number, desktop: { id: string; name: string }) {
  return {
    protocol,
    sessionId,
    vdiSessionId,
    wsPath: `/broker/v1/ws/${protocol === 'spice' ? 'spice' : 'console'}/${sessionId}`,
    password,
    expiresAt,
    desktop: { id: desktop.id, name: desktop.name },
  }
}
