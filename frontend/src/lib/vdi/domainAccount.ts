/**
 * The domain account a user opens their desktop with (roadmap#285): found in the
 * directory, then let into the desktop, alone of those ProxCenter lets in. Its
 * password is between the user, the portal and Windows: it is never seen here.
 */
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'

import { HELD_STATES } from './assign'
import { DirectoryError, type DomainUser, knownByAddress } from './directory'
import { withStoredDirectory } from './directorySignIn'
import { unlessAborted } from './infrastructure'
import { logVdiFailure, traceVdiFailure } from './log'
import { untilAnswered } from './windowsAccount'
import { allowDomainUser, CHANNEL_DOWN, LOCAL_TWIN } from './windowsGuest'
import { ACCOUNT_NAME_MAX } from './windowsScripts'

/** `domain`: `name` is what a tenant knows it by. */
export type DomainAccount = DomainUser & { domain: { name: string; dnsName: string } }

/** The answers of the broker, also when it is the desktop that refuses. */
export const REFUSED_STATUS = {
  windows_account_not_found: 409,
  windows_account_disabled: 409,
  windows_account_local_twin: 409,
  windows_domain_unreachable: 409,
  windows_account_failed: 502,
  domain_unavailable: 503,
} as const
type RefusalCode = keyof typeof REFUSED_STATUS

export class DomainAccountRefusal extends Error {
  readonly status: number
  constructor(readonly code: RefusalCode) {
    super(code)
    this.status = REFUSED_STATUS[code]
  }
}

/** Indirection for tests. The portal waits 40 s in all, and the desktop may still have to start. */
export const _impl = { directoryLimitMs: 10_000 }

/**
 * The account of `vdiUser` in the domain of their pool, in one sign-in: the very
 * person the realm knows when it is this directory, whatever their name has become,
 * else the one whose `userPrincipalName` is their address, where it may be believed.
 * Throws a `DomainAccountRefusal`.
 */
export async function domainAccountOf(pool: { domainId: string }, vdiUser: { realmId: string; subject: string; email: string; emailVerified: boolean | null }, signal: AbortSignal): Promise<DomainAccount> {
  const [domain, realm] = await Promise.all([
    prisma.vdiDomain.findUniqueOrThrow({ where: { id: pool.domainId } }),
    prisma.vdiRealm.findUniqueOrThrow({ where: { id: vdiUser.realmId }, select: { kind: true, emailsVerified: true } }),
  ])
  const byAddress = knownByAddress({ ...vdiUser, realm })
  const byId = realm.kind === 'ldap'
  const limit = AbortSignal.any([signal, AbortSignal.timeout(_impl.directoryLimitMs)])
  let user: DomainUser | null
  try {
    user = byId || byAddress ? await unlessAborted(withStoredDirectory(domain, async directory => {
      // No GUID in there, or one of another directory: nobody.
      const same = byId ? await directory.findUser({ guid: vdiUser.subject }) : null
      return same ?? (byAddress ? directory.findUser({ upn: vdiUser.email }) : null)
    }, { signal: limit }), limit) : null
  } catch (e) {
    if (!(e instanceof DirectoryError) && !limit.aborted) throw e
    if (!signal.aborted) traceVdiFailure(`directory of domain ${domain.id}`, e instanceof DirectoryError ? e.code : 'no answer in time')
    throw new DomainAccountRefusal('domain_unavailable')
  }

  if (!user) {
    if (!byAddress) traceVdiFailure(`account of a user of realm ${vdiUser.realmId} in domain ${domain.id}`, realm.emailsVerified ? 'the identity provider says that their address is not verified' : 'not looked for by address: the addresses of the realm are not marked as verified')
    throw new DomainAccountRefusal('windows_account_not_found')
  }
  if (user.disabled) throw new DomainAccountRefusal('windows_account_disabled')
  if (user.accountName.length > ACCOUNT_NAME_MAX) {
    traceVdiFailure(`account of user in domain ${domain.id}`, 'its name is longer than Windows takes')
    throw new DomainAccountRefusal('windows_account_failed')
  }
  return { ...user, domain: { name: domain.name, dnsName: domain.dnsName } }
}

/** `slow`: Windows had no time to answer, asking again is all there is to do. */
export type LetInResult = { ok: true } | { ok: false; code: 'slow' | 'windows_account_local_twin' | 'windows_domain_unreachable' | 'windows_account_failed' }

/** What ProxCenter changed in the group: `added`, the account; `replacedSid`, the one it had let in before, put out. */
export type GroupChange = { added: boolean; replacedSid: string | null }

/**
 * Makes `account` one of the Remote Desktop users of the desktop, in place of the
 * one ProxCenter had let in before. Its SID is recorded as ours before Windows gets
 * it: an answer that is lost leaves nothing in the group that nobody would remove.
 * One that is there and was never recorded is an administrator's: it is not claimed,
 * nor is one that turns out to be there when it is added. The name follows once
 * Windows has answered: a SID without one is an addition nobody has told of yet.
 *
 * One case is not told apart: the answer `added` is lost, then Windows says `hidden`.
 * We did add the account, and give it up as an administrator's. That side is the safe
 * one: at worst it keeps its place in the group of this desktop, where the other way
 * would put out one that an administrator had let in.
 *
 * `journal` is told once of what changed, also when the account could not be let in.
 *
 * Call it in the desktop's agent turn (desktopVm.ts). Of two processes at once, the
 * second finds that the row has changed, and looks again.
 */
export async function letDomainUserIn(desktop: { id: string }, vdiUser: { id: string }, account: DomainAccount, target: AgentTarget, signal: AbortSignal, journal: (change: GroupChange) => Promise<void>): Promise<LetInResult> {
  const what = `domain account on desktop ${desktop.id} (VMID ${target.vmid})`
  const failed = (e: unknown): LetInResult => {
    logVdiFailure(`${what} failed`, e)
    return { ok: false, code: 'windows_account_failed' }
  }
  const { sid, accountName } = account
  const theirs = { id: desktop.id, assignedVdiUserId: vdiUser.id, state: { in: HELD_STATES } }
  const change: GroupChange = { added: false, replacedSid: null }
  try {
    for (;;) {
      const row = await prisma.vdiDesktop.findFirst({ where: theirs, select: { windowsAccount: true, windowsAccountSid: true } })
      if (!row) return failed('the desktop is no longer assigned to this user')
      const recorded = row.windowsAccountSid
      const claimed = recorded === sid
      const r = await untilAnswered(what, () => allowDomainUser(target, { domain: account.domain.dnsName, sid, accountName, previousSid: claimed ? null : recorded, claimed }, signal), signal)
      if (!r) return { ok: false, code: 'slow' }
      if (r.ok === false) {
        if (r.detail === LOCAL_TWIN) return { ok: false, code: 'windows_account_local_twin' }
        if (!CHANNEL_DOWN.test(r.detail)) return failed(r.detail)
        traceVdiFailure(`${what}: the desktop does not reach its domain`, r.detail)
        return { ok: false, code: 'windows_domain_unreachable' }
      }

      const allowed = r.member !== 'absent'
      // Claimed, but nobody knows yet what came of it.
      const untold = claimed && row.windowsAccount === null
      const ours = !allowed || (claimed && !(untold && r.member === 'hidden'))
      const { count } = await prisma.vdiDesktop.updateMany({
        where: { ...theirs, windowsAccount: row.windowsAccount, windowsAccountSid: recorded },
        data: { windowsAccount: allowed ? accountName : null, windowsAccountSid: ours ? sid : null },
      })
      if (count !== 1) continue
      if (!claimed && recorded) change.replacedSid = recorded
      if (r.member === 'added' || (untold && r.member === 'there')) change.added = true
      if (allowed) return { ok: true }
    }
  } catch (e: unknown) {
    return signal.aborted ? { ok: false, code: 'slow' } : failed(e)
  } finally {
    if (change.added || change.replacedSid) await journal(change)
  }
}
