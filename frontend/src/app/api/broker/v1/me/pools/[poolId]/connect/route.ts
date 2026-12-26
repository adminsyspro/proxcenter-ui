// POST /broker/v1/me/pools/{poolId}/connect (roadmap#285): a console ticket
// on the portal user's desktop of a pool. The first connection assigns a
// ready desktop for good, a stopped desktop is powered on (bounded, 30 s),
// then a noVNC or SPICE session opens through the console path with the
// VdiSession id ws-proxy reports the end of. For RDP the ticket names the
// address the portal dials itself, and the certificate it must find there.
//
// Nothing is started nor opened before Proxmox itself says that the VMID is
// still this desktop's (409 desktop_unavailable: another VM has it; no answer:
// 502 desktop_start_failed, for RDP 409 desktop_starting).
//
// RDP needs an address inside the pool's networks and an account in the desktop,
// Windows or Linux. All of it is ready before the takeover: a refusal leaves the
// user's other sessions open. While the desktop starts, or Proxmox is slow, the
// answer is 409 desktop_starting: the portal asks again, on a rate of its own
// (429 rate_limited once it is used up). The account itself is never in this
// answer (sessions/{id}/credentials).
// On a Linux desktop the session is opened with the account. One that its user
// closed, from inside or by logoff, is not opened again by a console that
// reconnects (start: false): 409 signed_out.
//
// In a pool with a domain the account is the user's own. It is looked for in the
// directory, and its password asked for when the portal has none (409
// windows_password_required, with the account), before a desktop is handed out or
// started; the desktop lets it in where it would get an account of ours. One that
// does not reach its domain would call the right password wrong: 409
// windows_domain_unreachable, and the portal sends nothing.
//
// One console per desktop, like Horizon: before opening, every other open
// session of the desktop is ended `replaced` and its streams closed (4409),
// whichever device or portal holds it. takeover: false (a console
// reconnecting on its own) does not steal: 409 session_elsewhere while
// another session is open. replaces names the session the reconnecting
// console held: it is the caller's to close and never counts as elsewhere.
//
// Starting a desktop takes time: the realm may be detached from the portal
// meanwhile, long after the guard read the link. It is read again before the
// takeover, once the session exists (from there on, a detach finds the session
// and ends it) and just before the ticket.
//
// PVE cost: one read of the VM and one ticket call, plus one start task when
// the desktop is off. RDP has no ticket call, but the reads of its address and
// the commands of its guest agent.
import { setCachedGuestStatus } from '@/lib/cache/inventoryCache'
import { getConnectionById, type PveConn } from '@/lib/connections/getConnection'
import { openSpiceSession, openVncSession } from '@/lib/console/open'
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'
import { pveFetch } from '@/lib/proxmox/client'
import { waitForTask } from '@/lib/proxmox/tasks'
import { assignDesktop, HELD_STATES } from '@/lib/vdi/assign'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall, takeStartingToken } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError, readBody, windowsPasswordRequired } from '@/lib/vdi/broker/http'
import { ConnectRequest } from '@/lib/vdi/broker/schemas'
import { ROUTE_DEADLINE_MS, waitForDesktopAddress } from '@/lib/vdi/desktopAddress'
import { inAgentTurn, ownVm } from '@/lib/vdi/desktopVm'
import { type DomainAccount, domainAccountOf, DomainAccountRefusal, type GroupChange, letDomainUserIn, REFUSED_STATUS } from '@/lib/vdi/domainAccount'
import { entitledPools } from '@/lib/vdi/entitlements'
import { desktopSystem } from '@/lib/vdi/linuxGuest'
import { logVdiFailure, traceVdiFailure } from '@/lib/vdi/log'
import { tenantAllowsAddress } from '@/lib/vdi/networks'
import { portalServesRealm, REALM_DETACHED } from '@/lib/vdi/portalRealms'
import { endVdiSession, startVdiSession, type VdiSessionActor } from '@/lib/vdi/sessions'
import { closeVdiStreams } from '@/lib/vdi/streams'
import { ensureDesktopAccount, PASSWORD_RESET } from '@/lib/vdi/windowsAccount'

export const runtime = 'nodejs'

// Bounded well under the 60 s of the reverse proxy in front of ProxCenter.
const START_TIMEOUT_MS = 30_000
// What the console store keeps a SPICE ticket for (lib/console/session).
const SPICE_TICKET_MS = 30_000
/** The portal dials an RDP desktop as soon as it has the ticket; ProxCenter keeps nothing that expires. */
const RDP_TICKET_MS = 60_000
/** With less time left than this, asking the desktop for the account would only be cut short. */
const ACCOUNT_MIN_MS = 5_000
/** A desktop up for less than this may have no address from DHCP yet: read as one just started. */
const BOOT_S = 180
/** A Windows whose agent still says nothing after this is worth a line in the log: most answer within 90 s. */
const SILENT_S = 120
/** What an audit row keeps of the addresses a guest reports. */
const MAX_AUDITED_ADDRESSES = 16

type Desktop = { id: string; vmid: number; name: string }
/** The last step, once the session exists: what it answers is the ticket. */
type Opener = (vdiSessionId: string) => Promise<Record<string, unknown>>
/** `retry`: Windows is still starting, the same call is worth repeating. */
type Refusal = { ok: false; error: string; status: number; retry?: true }
/** `audited`: what the audit row of the session's start also says. */
type Prepared = { ok: true; open: Opener; audited?: Record<string, string> } | Refusal

const refuse = (error: string, status: number): Refusal => ({ ok: false, error, status })
const STARTING: Refusal = { ok: false, error: 'desktop_starting', status: 409, retry: true }

export async function POST(req: Request, ctx: { params: Promise<{ poolId: string }> }) {
  const routeStart = Date.now()
  // The portal gives up at 40 s: nothing goes on for nobody much longer than that.
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(ROUTE_DEADLINE_MS)])
  const res = await requireBrokerCall(req, { user: true, limit: 'connect' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, principal, vdiUser } = res
  const actor: VdiSessionActor = { call, vdiUser }
  const { poolId } = await ctx.params

  const pool = (await entitledPools(principal)).find(p => p.id === poolId)
  if (!pool) return brokerError('not_found', 404)
  const body = await readBody(req, ConnectRequest)
  if (!body) return brokerError('invalid_input', 400)
  const { protocol, start, takeover, replaces, passwordFor } = body
  if (!pool.protocols.includes(protocol)) return brokerError('protocol_not_allowed', 400)

  // Before a desktop is handed out: none could be opened.
  if (protocol === 'rdp' && pool.desktopNetworks.length === 0) return brokerError('pool_networks_missing', 409)

  // The user's own account, in a pool with a domain: nothing is taken nor started for somebody who cannot sign in.
  let own: DomainAccount | null = null
  if (protocol === 'rdp' && pool.domainId !== null) {
    try {
      own = await domainAccountOf({ domainId: pool.domainId }, vdiUser, signal)
    } catch (e: unknown) {
      if (e instanceof DomainAccountRefusal) return brokerError(e.code, e.status)
      throw e
    }
    const { accountName, domain: { dnsName } } = own
    if (passwordFor?.toLowerCase() !== dnsName.toLowerCase()) return windowsPasswordRequired({ username: accountName, domain: dnsName })
  }

  const assigned = await assignDesktop(principal, pool.id, protocol)
  if (assigned.ok === false) {
    return assigned.reason === 'not_entitled' ? brokerError('not_found', 404) : brokerError(assigned.reason, 409)
  }
  const desktop = assigned.desktop
  if (assigned.fresh) {
    await auditVdiPortal({ action: 'vdi.desktop.assign', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name, details: { poolId: pool.id, vmid: desktop.vmid } }, call, vdiUser)
      .catch(e => logVdiFailure(`audit vdi.desktop.assign of desktop ${desktop.id} not written`, e))
  }

  if (protocol === 'rdp' && !(desktop.rdpCertFingerprint && desktop.prepStep === null)) return brokerError('desktop_not_prepared', 409)

  // The other consoles of the desktop. `replaces` counts only when it is an
  // open session of this desktop and of the caller; anything else is ignored
  // without a word (no existence leak).
  const consoles = async () => {
    const open = await prisma.vdiSession.findMany({ where: { desktopId: desktop.id, endedAt: null }, select: { id: true, vdiUserId: true } })
    return { open, elsewhere: open.some(s => !(s.id === replaces && s.vdiUserId === vdiUser.id)) }
  }
  if (!takeover && (await consoles()).elsewhere) return brokerError('session_elsewhere', 409)

  const answer = (r: Refusal) => {
    const rate = r.retry ? takeStartingToken(vdiUser.id) : null
    if (rate?.ok === false) return brokerError('rate_limited', 429, { 'Retry-After': String(rate.retryAfterS) })
    return brokerError(r.error, r.status)
  }

  const conn = await getConnectionById(pool.connectionId)
  const vm = await ownVm(conn, pool.connectionId, desktop, signal)
  if (vm.own === false) {
    if (vm.foreign) return brokerError('desktop_unavailable', 409)
    return answer(protocol === 'rdp' ? STARTING : refuse('desktop_start_failed', 502))
  }
  const { node, uptime } = vm

  const off = vm.status !== 'running'
  const justStarted = off || (uptime !== null && uptime < BOOT_S)
  const upForLong = !off && (uptime === null || uptime >= SILENT_S)
  if (off) {
    // start: false is a console reconnecting: a desktop shut down from inside stays off.
    if (!start) return brokerError('desktop_off', 409)
    try {
      // Nobody waits for it any more: it stays off.
      signal.throwIfAborted()
      const upid = await pveFetch<string>(conn, `/nodes/${encodeURIComponent(node)}/qemu/${desktop.vmid}/status/start`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '',
      })
      // A start that ends with a warning has started the desktop.
      if (upid) await waitForTask(conn, node, String(upid), { acceptWarnings: true, timeoutMs: Math.min(START_TIMEOUT_MS, Math.max(1_000, routeStart + ROUTE_DEADLINE_MS - Date.now())) })
    } catch (e: unknown) {
      const why = String((e as Error | undefined)?.message)
      // Already running (started by someone else since the read) is fine; anything else stops here.
      if (!/already running/i.test(why)) {
        logVdiFailure(`start of desktop ${desktop.id} (VMID ${desktop.vmid}) failed`, e)
        // Out of time, or started by a task that goes on in Proxmox: for RDP the portal asks again.
        return answer(protocol === 'rdp' && (signal.aborted || /task timed out/i.test(why)) ? STARTING : refuse('desktop_start_failed', 502))
      }
    }
  }
  // The next read of the inventory must not show a stop it still remembers.
  setCachedGuestStatus(pool.connectionId, 'qemu', desktop.vmid, 'running')

  const prepared = await prepare()
  if (prepared.ok === false) return answer(prepared)

  const served = () => portalServesRealm(call.portalId, vdiUser.realmId)
  if (!(await served())) return brokerError('realm_not_served', 403)

  // Take the desktop over: end the others first, then close their streams.
  // Read again: another device may have opened one while this desktop started.
  const { open, elsewhere } = await consoles()
  if (!takeover && elsewhere) return brokerError('session_elsewhere', 409)
  for (const s of open) {
    await endVdiSession(s.id, 'replaced', actor)
    closeVdiStreams(s.id, 'replaced')
  }

  const session = await startVdiSession({ desktopId: desktop.id, vdiUserId: vdiUser.id, portalId: call.portalId, protocol, clientIp: call.ip || null }, actor, prepared.audited)
  const notServed = async () => {
    // False when the detach saw the session and ended it first.
    await endVdiSession(session.id, 'disconnected', actor, REALM_DETACHED)
    return brokerError('realm_not_served', 403)
  }
  try {
    if (!(await served())) return await notServed()
    const data = await prepared.open(session.id)
    if (!(await served())) return await notServed()
    return brokerData(data)
  } catch (e: unknown) {
    logVdiFailure(`${protocol} console of desktop ${desktop.id} (VMID ${desktop.vmid}) could not open`, e)
    await endVdiSession(session.id, 'upstream_error', actor)
    return brokerError('console_unavailable', 502)
  }

  /** Everything the protocol needs before the takeover. A protocol without a case does not compile. */
  async function prepare(): Promise<Prepared> {
    switch (protocol) {
      case 'novnc':
      case 'spice':
        return { ok: true, open: consoleOpener(protocol, conn, node, desktop) }
      case 'rdp':
        // The address and the account in one turn: both are asked of the guest agent.
        // Once the signal fires the answer is `starting`, whatever that turn still
        // finds out: the other sessions stay open for a portal that has left.
        return inAgentTurn(desktop.id, signal, prepareRdp).catch((e: unknown) => {
          if (signal.aborted) return STARTING
          throw e
        })
      default: {
        const never: never = protocol
        throw new Error(`no way to open protocol ${String(never)}`)
      }
    }
  }

  async function prepareRdp(): Promise<Prepared> {
    const { id, vmid } = desktop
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
    if (!allowed) return addressRefused([found.address])

    if (routeStart + ROUTE_DEADLINE_MS - Date.now() < ACCOUNT_MIN_MS) return STARTING
    const account = await prepareAccount({ conn, node, vmid })
    if (account.ok === false) return account

    // Released, or its certificate replaced by an admin, while Windows was busy.
    const now = await prisma.vdiDesktop.findFirst({ where: { id, assignedVdiUserId: vdiUser.id, state: { in: HELD_STATES } }, select: { rdpCertFingerprint: true } })
    if (!now?.rdpCertFingerprint) return refuse('desktop_unavailable', 409)
    const certFingerprint = now.rdpCertFingerprint
    return {
      ok: true,
      audited: account.audited,
      open: async vdiSessionId => ({
        protocol: 'rdp', vdiSessionId, host: found.address, port: 3389, remoteApp: null, certFingerprint,
        expiresAt: Date.now() + RDP_TICKET_MS, desktop: { id, name: desktop.name }, app: null,
      }),
    }
  }

  /** The account the portal will sign in with: the user's own let in, or one of ours. */
  async function prepareAccount(target: AgentTarget): Promise<{ ok: true; audited?: Record<string, string> } | Refusal> {
    if (own) {
      const account = { windowsAccount: own.accountName, windowsAccountSid: own.sid, domain: own.domain.name }
      const letIn = await letDomainUserIn(desktop, vdiUser, own, target, signal, change => auditGroup(change, account))
      if (letIn.ok === false) return letIn.code === 'slow' ? noAccount() : refuse(letIn.code, REFUSED_STATUS[letIn.code])
      return { ok: true, audited: account }
    }
    const account = await ensureDesktopAccount(desktop, vdiUser, target, start, signal)
    if (account.ok === false && account.signedOut) return refuse('signed_out', 409)
    if (account.ok === false) return account.slow ? noAccount(account.why) : refuse('windows_account_failed', 502)
    return { ok: true, audited: account.warning === PASSWORD_RESET ? { warning: PASSWORD_RESET } : undefined }
  }

  /** Who may open the desktop has changed, whether or not the console opens after that. */
  async function auditGroup({ added, replacedSid }: GroupChange, { domain, ...account }: Record<string, string>): Promise<void> {
    await auditVdiPortal({
      action: 'vdi.desktop.account', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name,
      details: { poolId: pool.id, vmid: desktop.vmid, domain, ...(added && account), ...(replacedSid && { replacedAccountSid: replacedSid }) },
    }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.desktop.account of desktop ${desktop.id} not written`, e))
  }

  /** The desktop had no time to answer for the account, or to be ready for it (`why`): the portal asks again, so a line here is all that says it of a desktop up for long. */
  function noAccount(why?: string): Refusal {
    const system = desktopSystem(desktop.machineSid) === 'linux' ? 'Linux' : 'Windows'
    if (upForLong && signal.reason?.name === 'TimeoutError') traceVdiFailure(`${system} account of desktop ${desktop.id} (VMID ${desktop.vmid})`, why ? `${system} was not ready before the end of the request: ${why}` : `no answer from ${system} before the end of the request`)
    return STARTING
  }

  /** The portal gives up before the refusal is final: without a line here, a wrong network or a hung Windows would leave no trace. */
  function traceNoAddress(addresses: string[]) {
    const what = `RDP address of desktop ${desktop.id} (VMID ${desktop.vmid})`
    if (addresses.length > 0) traceVdiFailure(what, `not in the networks of the pool, or of the infrastructure, waiting for another one: ${addresses.slice(0, MAX_AUDITED_ADDRESSES).join(', ')}`)
    else if (upForLong) traceVdiFailure(what, 'the guest agent does not answer, or gives no address')
  }

  async function addressRefused(addresses: string[]): Promise<Refusal> {
    await auditVdiPortal({
      action: 'vdi.desktop.address_refused', status: 'failure', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name,
      details: { poolId: pool.id, vmid: desktop.vmid, addresses: addresses.slice(0, MAX_AUDITED_ADDRESSES), networks: pool.desktopNetworks },
    }, call, vdiUser).catch(e => logVdiFailure(`audit vdi.desktop.address_refused of desktop ${desktop.id} not written`, e))
    return refuse('address_not_in_pool_networks', 409)
  }
}

/** The consoles ProxCenter relays itself, opened through Proxmox. */
function consoleOpener(protocol: 'novnc' | 'spice', conn: PveConn, node: string, desktop: Desktop): Opener {
  return async vdiSessionId => {
    const vmid = String(desktop.vmid)
    const spiceExpiresAt = Date.now() + SPICE_TICKET_MS
    const opened = protocol === 'spice'
      ? { ...(await openSpiceSession(conn, { node, vmid, vdiSessionId })), expiresAt: spiceExpiresAt }
      : await openVncSession(conn, { node, type: 'qemu', vmid, vdiSessionId })
    return {
      protocol,
      sessionId: opened.sessionId,
      vdiSessionId,
      wsPath: `/broker/v1/ws/${protocol === 'spice' ? 'spice' : 'console'}/${opened.sessionId}`,
      password: opened.password,
      expiresAt: opened.expiresAt,
      desktop: { id: desktop.id, name: desktop.name },
    }
  }
}
