// POST /broker/v1/me/pools/{poolId}/connect (roadmap#285): opens the portal
// user's desktop of a pool over RDP. The first connection assigns a ready
// desktop for good, a stopped desktop is powered on (bounded, 30 s), then the
// ticket names the address the portal dials itself, and the certificate it must
// find there.
//
// A pool made before RDP opens nothing (409 desktop_not_prepared): no desktop of
// it is handed out nor started, and the one its user has is left as it is.
//
// Nothing is started nor opened before Proxmox itself says that the VMID is
// still this desktop's (409 desktop_unavailable: another VM has it; no answer:
// 409 desktop_starting).
//
// A desktop needs an address inside the pool's networks and an account in it,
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
// A desktop whose pool signs it out, or shuts it down, once its user has left is not opened
// while that is under way: 409 desktop_starting, then as usual.
//
// One console per desktop, like Horizon: before opening, every other open
// session of the desktop is ended `replaced`, whichever device or portal holds
// it: that portal reads it at its next heartbeat. takeover: false (a console
// reconnecting on its own) does not steal: 409 session_elsewhere while
// another session is open. replaces names the session the reconnecting
// console held: it is the caller's to close and never counts as elsewhere.
//
// Starting a desktop takes time: the realm may be detached from the portal
// meanwhile, long after the guard read the link. It is read again before the
// takeover, and once the session exists: from there on, a detach finds the
// session and ends it.
//
// PVE cost: one read of the VM, the reads of its address and the commands of its
// guest agent, plus one start task when the desktop is off.
import { setCachedGuestStatus } from '@/lib/cache/inventoryCache'
import { getConnectionById } from '@/lib/connections/getConnection'
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'
import { pveFetch } from '@/lib/proxmox/client'
import { waitForTask } from '@/lib/proxmox/tasks'
import { assignDesktop, HELD_STATES, isPrepared } from '@/lib/vdi/assign'
import { auditVdiPortal } from '@/lib/vdi/broker/audit'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerError, readBody } from '@/lib/vdi/broker/http'
import { answerRefusal, answerTicket, bootAge, openingAddress, ownAccount, realmServed, type Refusal, refuse, STARTING } from '@/lib/vdi/broker/openSession'
import { ConnectRequest } from '@/lib/vdi/broker/schemas'
import { ROUTE_DEADLINE_MS } from '@/lib/vdi/desktopAddress'
import { inAgentTurn, ownVm } from '@/lib/vdi/desktopVm'
import { type DomainAccount, type GroupChange, letDomainUserIn, REFUSED_STATUS } from '@/lib/vdi/domainAccount'
import { entitledPools } from '@/lib/vdi/entitlements'
import { desktopSystem } from '@/lib/vdi/linuxGuest'
import { logVdiFailure, traceVdiFailure } from '@/lib/vdi/log'
import { isClosing, redirectionsOf, toEnforce, watermarkOf } from '@/lib/vdi/poolRules'
import { offersRdp } from '@/lib/vdi/rdpSteps'
import { endVdiSession, startVdiSession, type VdiSessionActor } from '@/lib/vdi/sessions'
import { askForDesktop } from '@/lib/vdi/sessionState'
import { ensureDesktopAccount, PASSWORD_RESET } from '@/lib/vdi/windowsAccount'

export const runtime = 'nodejs'

// Bounded well under the 60 s of the reverse proxy in front of ProxCenter.
const START_TIMEOUT_MS = 30_000
/** With less time left than this, asking the desktop for the account would only be cut short. */
const ACCOUNT_MIN_MS = 5_000
/** `audited`: what the audit row of the session's start also says. */
type Prepared = { ok: true; host: string; certFingerprint: string; audited?: Record<string, string> } | Refusal

export async function POST(req: Request, ctx: { params: Promise<{ poolId: string }> }) {
  const routeStart = Date.now()
  // The portal gives up at 40 s: nothing goes on for nobody much longer than that.
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(ROUTE_DEADLINE_MS)])
  const res = await requireBrokerCall(req, { user: true, limit: 'connect' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { call, principal, vdiUser } = res
  const actor: VdiSessionActor = { call, vdiUser }
  const { poolId } = await ctx.params

  const entitled = (await entitledPools(principal)).find(p => p.id === poolId)
  if (!entitled) return brokerError('not_found', 404)
  const pool = entitled
  const body = await readBody(req, ConnectRequest)
  if (!body) return brokerError('invalid_input', 400)
  const { start, takeover, replaces, passwordFor, enforces } = body

  // Before a desktop is handed out: none could be opened.
  if (!offersRdp(pool)) return brokerError('desktop_not_prepared', 409)
  if (pool.desktopNetworks.length === 0) return brokerError('pool_networks_missing', 409)
  // An older portal would open it as if the pool had no such rule.
  if (toEnforce(pool).some(rule => !enforces.includes(rule))) return brokerError('portal_outdated', 409)

  // The user's own account, in a pool with a domain: nothing is taken nor started for somebody who cannot sign in.
  let own: DomainAccount | null = null
  if (pool.domainId !== null) {
    const theirs = await ownAccount(pool.domainId, actor, passwordFor, signal)
    if (theirs.ok === false) return theirs.answer
    own = theirs.own
  }

  const assigned = await assignDesktop(principal, pool.id)
  if (assigned.ok === false) {
    return assigned.reason === 'not_entitled' ? brokerError('not_found', 404) : brokerError(assigned.reason, 409)
  }
  const desktop = assigned.desktop
  if (assigned.fresh) {
    await auditVdiPortal({ action: 'vdi.desktop.assign', resourceType: 'vdi_desktop', resourceId: desktop.id, resourceName: desktop.name, details: { poolId: pool.id, vmid: desktop.vmid } }, call, vdiUser)
      .catch(e => logVdiFailure(`audit vdi.desktop.assign of desktop ${desktop.id} not written`, e))
  }

  // The one its user has may be from before RDP.
  if (!isPrepared(desktop)) return brokerError('desktop_not_prepared', 409)

  // The other consoles of the desktop. `replaces` counts only when it is an
  // open session of this desktop and of the caller; anything else is ignored
  // without a word (no existence leak).
  const consoles = async () => {
    const open = await prisma.vdiSession.findMany({ where: { desktopId: desktop.id, endedAt: null }, select: { id: true, vdiUserId: true } })
    return { open, elsewhere: open.some(s => !(s.id === replaces && s.vdiUserId === vdiUser.id)) }
  }
  if (!takeover && (await consoles()).elsewhere) return brokerError('session_elsewhere', 409)

  const answer = (r: Refusal) => answerRefusal(r, vdiUser.id)

  // From now on the rules of the pool leave it alone, unless they are at work on it already.
  const { closingAt, signedOutAt } = (await askForDesktop(desktop.id)) ?? desktop
  const conn = await getConnectionById(pool.connectionId)
  const vm = await ownVm(conn, pool.connectionId, desktop, signal)
  if (vm.own === false) {
    if (vm.foreign) return brokerError('desktop_unavailable', 409)
    return answer(STARTING)
  }
  const { node, uptime } = vm

  const off = vm.status !== 'running'
  // ProxCenter signs its last session out, or shuts it down (sessionRules.ts): the portal asks again,
  // until that is over. Off, or started since, it is.
  if (closingAt !== null) {
    const startedSince = uptime !== null && Date.now() - uptime * 1000 > closingAt.getTime()
    if (!off && !startedSince && isClosing({ closingAt })) return answer(STARTING)
    await prisma.vdiDesktop.updateMany({ where: { id: desktop.id, closingAt }, data: { closingAt: null } })
  }
  const { justStarted, upForLong } = off ? { justStarted: true, upForLong: false } : bootAge(uptime)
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
        // Out of time, or started by a task that goes on in Proxmox: the portal asks again.
        return answer(signal.aborted || /task timed out/i.test(why) ? STARTING : refuse('desktop_start_failed', 502))
      }
    }
  }
  // The next read of the inventory must not show a stop it still remembers.
  setCachedGuestStatus(pool.connectionId, 'qemu', desktop.vmid, 'running')

  // The address and the account in one turn: both are asked of the guest agent.
  // Once the signal fires the answer is `starting`, whatever that turn still
  // finds out: the other sessions stay open for a portal that has left.
  const prepared = await inAgentTurn(desktop.id, signal, prepare).catch((e: unknown) => {
    if (signal.aborted) return STARTING
    throw e
  })
  if (prepared.ok === false) return answer(prepared)

  if (!(await realmServed(actor))) return brokerError('realm_not_served', 403)

  // Take the desktop over.
  // Read again: another device may have opened one while this desktop started.
  const { open, elsewhere } = await consoles()
  if (!takeover && elsewhere) return brokerError('session_elsewhere', 409)
  for (const s of open) await endVdiSession(s.id, 'replaced', actor)

  // Null: ProxCenter closed it, or began to, while it was made ready.
  const session = await startVdiSession({ desktopId: desktop.id, vdiUserId: vdiUser.id, portalId: call.portalId, protocol: 'rdp', clientIp: call.ip || null, signedOutAt }, actor, prepared.audited)
  if (!session) return answer(STARTING)
  return answerTicket(session, desktop, { host: prepared.host, certFingerprint: prepared.certFingerprint, remoteApp: null, app: null, idleMinutes: pool.idleMinutes, redirections: redirectionsOf(pool), watermark: watermarkOf(pool, vdiUser, desktop.name) }, actor)

  /** Everything the session needs before the takeover. */
  async function prepare(): Promise<Prepared> {
    const { id, vmid } = desktop
    const address = await openingAddress({ pool, machine: desktop, conn, node, justStarted, upForLong, routeStart, signal, actor })
    if (address.ok === false) return address

    if (routeStart + ROUTE_DEADLINE_MS - Date.now() < ACCOUNT_MIN_MS) return STARTING
    const account = await prepareAccount({ conn, node, vmid })
    if (account.ok === false) return account

    // Released, or its certificate replaced by an admin, while Windows was busy.
    const now = await prisma.vdiDesktop.findFirst({ where: { id, assignedVdiUserId: vdiUser.id, state: { in: HELD_STATES } }, select: { rdpCertFingerprint: true } })
    if (!now?.rdpCertFingerprint) return refuse('desktop_unavailable', 409)
    return { ok: true, host: address.host, certFingerprint: now.rdpCertFingerprint, audited: account.audited }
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
}
