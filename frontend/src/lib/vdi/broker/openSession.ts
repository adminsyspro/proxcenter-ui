/**
 * What opening a desktop and opening a published application have in common
 * (roadmap#285): the user's own account, the address the portal dials, and the ticket of
 * a session once it is started. Who is let into Windows, and which sessions are taken
 * over, is not: each route has its own.
 */
import type { VdiPool, VdiSession } from '@prisma/client'
import type { z } from 'zod'

import type { PveConn } from '@/lib/connections/getConnection'

import { ofServer } from '../appsPool'
import { waitForDesktopAddress } from '../desktopAddress'
import { type DomainAccount, domainAccountOf, DomainAccountRefusal } from '../domainAccount'
import { logVdiFailure, traceVdiFailure } from '../log'
import { tenantAllowsAddress } from '../networks'
import { portalServesRealm, REALM_DETACHED } from '../portalRealms'
import { endVdiSession, type VdiSessionActor } from '../sessions'
import { auditVdiPortal } from './audit'
import { takeStartingToken } from './guard'
import { brokerData, brokerError, windowsPasswordRequired } from './http'
import type { RdpTicketData } from './schemas'

/** The portal dials the desktop as soon as it has the ticket; ProxCenter keeps nothing that expires. */
const RDP_TICKET_MS = 60_000
/** A desktop up for less than this may have no address from DHCP yet: read as one just started. */
const BOOT_S = 180
/** A Windows whose agent still says nothing after this is worth a line in the log: most answer within 90 s. */
const SILENT_S = 120
/** What an audit row keeps of the addresses a guest reports. */
const MAX_AUDITED_ADDRESSES = 16

/** `retry`: Windows is still starting, the same call is worth repeating. */
export type Refusal = { ok: false; error: string; status: number; retry?: true }

export const refuse = (error: string, status: number): Refusal => ({ ok: false, error, status })
export const STARTING: Refusal = { ok: false, error: 'desktop_starting', status: 409, retry: true }

/** The answer of a refusal: one worth repeating is counted on a rate of its own. */
export function answerRefusal({ error, status, retry }: Refusal, vdiUserId: string): Response {
  const rate = retry ? takeStartingToken(vdiUserId) : null
  if (rate?.ok === false) return brokerError('rate_limited', 429, { 'Retry-After': String(rate.retryAfterS) })
  return brokerError(error, status)
}

/** The user's own account in the domain of the pool, or the answer to give: none that can open, or its password to ask for. */
export async function ownAccount(domainId: string, { vdiUser }: VdiSessionActor, passwordFor: string | null, signal: AbortSignal): Promise<{ ok: true; own: DomainAccount } | { ok: false; answer: Response }> {
  let own: DomainAccount
  try {
    own = await domainAccountOf({ domainId }, vdiUser, signal)
  } catch (e: unknown) {
    if (e instanceof DomainAccountRefusal) return { ok: false, answer: brokerError(e.code, e.status) }
    throw e
  }
  const { accountName, domain: { dnsName } } = own
  if (passwordFor?.toLowerCase() !== dnsName.toLowerCase()) return { ok: false, answer: windowsPasswordRequired({ username: accountName, domain: dnsName }) }
  return { ok: true, own }
}

/** What the uptime of a machine that is on, null when Proxmox did not say, tells of its Windows. */
export const bootAge = (uptime: number | null) => ({ justStarted: uptime !== null && uptime < BOOT_S, upForLong: uptime === null || uptime >= SILENT_S })

/** `name`: what it is called in an audit row. */
type Machine = { id: string; vmid: number; name: string }

/** The address the portal dials, one its pool and its tenant allow. To be called in the agent turn of the machine. */
export async function openingAddress({ pool, machine: { id, vmid, name }, conn, node, justStarted, upForLong, routeStart, signal, actor: { call, vdiUser } }: {
  pool: Pick<VdiPool, 'id' | 'type' | 'tenantId' | 'desktopNetworks'>
  machine: Machine
  conn: PveConn
  node: string
  justStarted: boolean
  upForLong: boolean
  routeStart: number
  signal: AbortSignal
  actor: VdiSessionActor
}): Promise<{ ok: true; host: string } | Refusal> {
  const found = await waitForDesktopAddress(conn, node, vmid, { tenantId: pool.tenantId, networks: pool.desktopNetworks, justStarted, routeStart, signal })
  // Cut short, it may have refused an address it had no time to compare.
  if (signal.aborted) return STARTING
  // On a desktop that has just started, DHCP may still give the right one.
  if ('refused' in found) {
    if (found.refused.length > 0 && !justStarted) return addressRefused(found.refused)
    traceNoAddress(found.refused)
    return STARTING
  }
  const allowed = await tenantAllowsAddress(pool.tenantId, found.address).catch((e: unknown) => {
    logVdiFailure(`networks of the tenant of desktop ${id} unreadable`, e)
    return false
  })
  return allowed ? { ok: true, host: found.address } : addressRefused([found.address])

  /** The portal gives up before the refusal is final: without a line here, a wrong network or a hung Windows would leave no trace. */
  function traceNoAddress(addresses: string[]) {
    const what = `RDP address of desktop ${id} (VMID ${vmid})`
    if (addresses.length > 0) traceVdiFailure(what, `not in the networks of the pool, or of the infrastructure, waiting for another one: ${addresses.slice(0, MAX_AUDITED_ADDRESSES).join(', ')}`)
    else if (upForLong) traceVdiFailure(what, 'the guest agent does not answer, or gives no address')
  }

  async function addressRefused(addresses: string[]): Promise<Refusal> {
    await auditVdiPortal({
      action: 'vdi.desktop.address_refused', status: 'failure', resourceType: 'vdi_desktop', resourceId: id, resourceName: name,
      details: { ...ofServer(pool), poolId: pool.id, vmid, addresses: addresses.slice(0, MAX_AUDITED_ADDRESSES), networks: pool.desktopNetworks },
    }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.desktop.address_refused of desktop ${id} not written`, e))
    return refuse('address_not_in_pool_networks', 409)
  }
}

export const realmServed = ({ call, vdiUser }: VdiSessionActor) => portalServesRealm(call.portalId, vdiUser.realmId)

type Ticket = Pick<z.input<typeof RdpTicketData>, 'host' | 'certFingerprint' | 'remoteApp' | 'app' | 'idleMinutes' | 'redirections' | 'watermark'>

/**
 * The ticket of a session that was just started. The realm is read again: from here on, a
 * detach finds the session and ends it. A session without a ticket is not left open.
 * `last`: what is only done once nothing can be refused any more.
 */
export async function answerTicket(session: Pick<VdiSession, 'id'>, { id, vmid, name }: Machine, ticket: Ticket, actor: VdiSessionActor, last?: () => Promise<void>): Promise<Response> {
  try {
    if (!(await realmServed(actor))) {
      // False when the detach saw the session and ended it first.
      await endVdiSession(session.id, 'disconnected', actor, REALM_DETACHED)
      return brokerError('realm_not_served', 403)
    }
    await last?.()
  } catch (e: unknown) {
    logVdiFailure(`session of desktop ${id} (VMID ${vmid}) could not open`, e)
    await endVdiSession(session.id, 'upstream_error', actor)
    return brokerError('console_unavailable', 502)
  }
  const { host, remoteApp, certFingerprint, app, idleMinutes, redirections, watermark } = ticket
  return brokerData({ protocol: 'rdp', vdiSessionId: session.id, host, port: 3389, remoteApp, certFingerprint, expiresAt: Date.now() + RDP_TICKET_MS, desktop: { id, name }, app, idleMinutes, redirections, watermark })
}
