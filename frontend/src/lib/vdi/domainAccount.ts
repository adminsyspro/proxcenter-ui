/**
 * The domain account a user opens their desktop with (roadmap#285): found in the
 * directory, then let into the desktop, alone of those ProxCenter lets in. Its
 * password is between the user, the portal and Windows: it is never seen here.
 */
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'

import { HELD_STATES } from './assign'
import { DirectoryError, type DomainUser } from './directory'
import { withStoredDirectory } from './directorySignIn'
import { unlessAborted } from './infrastructure'
import { logVdiFailure, traceVdiFailure } from './log'
import { untilAnswered } from './windowsAccount'
import { allowDomainUser, LOCAL_TWIN } from './windowsGuest'
import { ACCOUNT_NAME_MAX } from './windowsScripts'

/** `domain`: `name` is what a tenant knows it by. */
export type DomainAccount = DomainUser & { domain: { name: string; dnsName: string } }

/** The answers of the broker, also when it is the desktop that refuses. */
export const REFUSED_STATUS = {
  windows_account_not_found: 409,
  windows_account_disabled: 409,
  windows_account_local_twin: 409,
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
 * else the one whose `userPrincipalName` is their address.
 * Throws a `DomainAccountRefusal`.
 */
export async function domainAccountOf(pool: { domainId: string }, vdiUser: { realmId: string; subject: string; email: string }, signal: AbortSignal): Promise<DomainAccount> {
  const [domain, realm] = await Promise.all([
    prisma.vdiDomain.findUniqueOrThrow({ where: { id: pool.domainId } }),
    prisma.vdiRealm.findUniqueOrThrow({ where: { id: vdiUser.realmId }, select: { kind: true } }),
  ])
  const limit = AbortSignal.any([signal, AbortSignal.timeout(_impl.directoryLimitMs)])
  let user: DomainUser | null
  try {
    user = await unlessAborted(withStoredDirectory(domain, async directory => {
      // No GUID in there, or one of another directory: nobody.
      const same = realm.kind === 'ldap' ? await directory.findUser({ guid: vdiUser.subject }) : null
      return same ?? directory.findUser({ upn: vdiUser.email })
    }, { signal: limit }), limit)
  } catch (e) {
    if (!(e instanceof DirectoryError) && !limit.aborted) throw e
    if (!signal.aborted) traceVdiFailure(`directory of domain ${domain.id}`, e instanceof DirectoryError ? e.code : 'no answer in time')
    throw new DomainAccountRefusal('domain_unavailable')
  }

  if (!user) throw new DomainAccountRefusal('windows_account_not_found')
  if (user.disabled) throw new DomainAccountRefusal('windows_account_disabled')
  if (user.accountName.length > ACCOUNT_NAME_MAX) {
    traceVdiFailure(`account of user in domain ${domain.id}`, 'its name is longer than Windows takes')
    throw new DomainAccountRefusal('windows_account_failed')
  }
  return { ...user, domain: { name: domain.name, dnsName: domain.dnsName } }
}

/** `slow`: Windows had no time to answer, asking again is all there is to do. */
export type LetInResult = { ok: true } | { ok: false; code: 'slow' | 'windows_account_local_twin' | 'windows_account_failed' }

/**
 * Makes `account` one of the Remote Desktop users of the desktop, in place of the
 * one ProxCenter had let in before. Its SID is recorded as ours before Windows gets
 * it: an answer that is lost leaves nothing in the group that nobody would remove.
 * One that is there and was never recorded is an administrator's: it is not claimed.
 *
 * Call it in the desktop's agent turn (desktopVm.ts). Of two processes at once, the
 * second finds that the row has changed, and looks again.
 */
export async function letDomainUserIn(desktop: { id: string }, vdiUser: { id: string }, account: DomainAccount, target: AgentTarget, signal: AbortSignal): Promise<LetInResult> {
  const what = `domain account on desktop ${desktop.id} (VMID ${target.vmid})`
  const failed = (e: unknown): LetInResult => {
    logVdiFailure(`${what} failed`, e)
    return { ok: false, code: 'windows_account_failed' }
  }
  const { sid, accountName } = account
  const theirs = { id: desktop.id, assignedVdiUserId: vdiUser.id, state: { in: HELD_STATES } }
  try {
    for (;;) {
      const row = await prisma.vdiDesktop.findFirst({ where: theirs, select: { windowsAccountSid: true } })
      if (!row) return failed('the desktop is no longer assigned to this user')
      const recorded = row.windowsAccountSid
      const claimed = recorded === sid
      const r = await untilAnswered(what, () => allowDomainUser(target, { domain: account.domain.dnsName, sid, accountName, previousSid: claimed ? null : recorded, claimed }, signal), signal)
      if (!r) return { ok: false, code: 'slow' }
      if (r.ok === false) return r.detail === LOCAL_TWIN ? { ok: false, code: 'windows_account_local_twin' } : failed(r.detail)

      const { count } = await prisma.vdiDesktop.updateMany({
        where: { ...theirs, windowsAccountSid: recorded },
        data: { windowsAccount: accountName, windowsAccountSid: r.allowed && !claimed ? null : sid },
      })
      if (count === 1 && r.allowed) return { ok: true }
    }
  } catch (e: unknown) {
    return signal.aborted ? { ok: false, code: 'slow' } : failed(e)
  }
}
