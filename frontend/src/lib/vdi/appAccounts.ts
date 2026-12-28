/**
 * The domain accounts that may open a session on the servers of a pool of applications
 * (roadmap#285): members of their Remote Desktop users. ProxCenter lets a person in at
 * their first opening, and takes them out once nobody who uses that account has a right
 * on the pool. `admittedAt` says that Windows has it, so that nothing is asked again.
 *
 * Both are done in the turn of the server. With two ProxCenter, what was read is read
 * again under the lock of the places (appPlaces.ts), and a row stays for as long as an
 * opening may be letting its account in: an account without a row would never leave.
 */
import type { Prisma, VdiDesktop, VdiPool, VdiServerAccount } from '@prisma/client'

import { audit as writeAudit, type AuditLogEntry } from '@/lib/audit'
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'

import { inAgentTurn } from './agentTurns'
import { withPlaces } from './appPlaces'
import type { DomainAccount, LetInResult } from './domainAccount'
import { names } from './entitlements'
import { logVdiFailure, traceVdiFailure } from './log'
import { untilAnswered } from './windowsAccount'
import { CALL_MAX, changeServerMembers, CHANNEL_DOWN } from './windowsGuest'

type Pool = Pick<VdiPool, 'id' | 'tenantId'>
type Server = Pick<VdiDesktop, 'id' | 'vmid' | 'name'>
type Change = Omit<Parameters<typeof changeServerMembers>[1], 'domain'>
type Members = Extract<Awaited<ReturnType<typeof changeServerMembers>>, { ok: true }>

/** What the script says before it changes anything. */
const NOTHING_DONE = /^(domain|channel|members|account): /

const WITH_USERS = { users: { select: { vdiUser: { select: { id: true, tenantId: true, realmId: true, groups: true, disabled: true, realm: { select: { enabled: true } } } } } } } satisfies Prisma.VdiServerAccountInclude
type WithUsers = Prisma.VdiServerAccountGetPayload<{ include: typeof WITH_USERS }>

/**
 * Has one of the users of an account a right on the pool? By their groups at their last
 * sign-in. An application that is turned off counts: like a pause, it puts nobody out.
 */
async function rightsOn(poolId: string, db: Prisma.TransactionClient = prisma): Promise<(account: WithUsers) => boolean> {
  const rights = await db.vdiAppEntitlement.findMany({ where: { app: { poolId } }, select: { vdiUserId: true, realmId: true, groupRef: true } })
  return ({ users }) => users.some(({ vdiUser: { id: vdiUserId, realm, disabled, ...user } }) => !disabled && realm.enabled && rights.some(r => names(r, { vdiUserId, ...user })))
}

/** Never throws: what was done in Windows is done. */
async function journal(audit: (entry: AuditLogEntry) => Promise<unknown>, pool: Pool, server: Server, change: 'added' | 'removed', account: Pick<VdiServerAccount, 'id' | 'sid' | 'accountName'>) {
  try {
    await audit({
      action: 'vdi.server.account', category: 'vdi', resourceType: 'vdi_desktop', resourceId: server.id, resourceName: server.name, tenantId: pool.tenantId,
      details: { poolId: pool.id, vmid: server.vmid, change, windowsAccount: account.accountName, windowsAccountSid: account.sid },
    })
  } catch (e) {
    logVdiFailure(`audit vdi.server.account of account ${account.id} not written`, e)
  }
}

/**
 * The accounts to let in with `accountId`, itself first: those of the server whose
 * opening is under way. They are recorded as ours before Windows is asked, as in
 * `letDomainUserIn`: an answer that is lost leaves nobody in that ProxCenter would not
 * take out. `claimed`: by this very call. Null when `accountId` does not wait.
 */
const claimWaiting = (poolId: string, serverId: string, accountId: string) => withPlaces(poolId, async tx => {
  const rows = await tx.vdiServerAccount.findMany({
    where: { desktopId: serverId, admittedAt: null, OR: [{ id: accountId }, { placeAt: { not: null }, heldUntil: { gt: new Date() } }] },
    include: WITH_USERS, orderBy: { heldUntil: 'asc' },
  })
  const first = rows.find(a => a.id === accountId)
  if (!first) return null
  const hasRight = await rightsOn(poolId, tx)
  const waiting = [first, ...rows.filter(a => a !== first && hasRight(a))].slice(0, CALL_MAX)
  await tx.vdiServerAccount.updateMany({ where: { id: { in: waiting.map(a => a.id) } }, data: { ours: true } })
  return waiting.map(({ users: _, ...account }) => ({ ...account, claimed: !account.ours }))
})
type Waiting = NonNullable<Awaited<ReturnType<typeof claimWaiting>>>[number]

/** Another ProxCenter may have let it in since. */
const giveUp = (accounts: Waiting[]) => Promise.all(accounts.filter(a => a.claimed).map(({ id }) =>
  prisma.vdiServerAccount.updateMany({ where: { id, admittedAt: null }, data: { ours: false } })))

/**
 * Keeps what Windows said of an account that is in now. True when that is news.
 * `there`, for one claimed by this call and asked for once, is an administrator's: it is
 * not ours to take out. After a silence nobody can tell, and it stays ours.
 */
async function keepAdmitted({ id, claimed, usedAt }: Waiting, member: 'there' | 'added', askedOnce: boolean): Promise<boolean> {
  const theirs = member === 'there' && claimed && askedOnce
  const first = await prisma.vdiServerAccount.updateMany({ where: { id, admittedAt: null }, data: { admittedAt: new Date(), ...(theirs && { ours: false }) } })
  if (member === 'added') {
    // Another ProxCenter that asked after us found it there, and may have taken it for an administrator's.
    const regained = await prisma.vdiServerAccount.updateMany({ where: { id, ours: false }, data: { ours: true } })
    return first.count + regained.count > 0
  }
  // Ours, and never used: the answer that added it was lost.
  return !theirs && usedAt === null && first.count > 0
}

/**
 * Lets the account of a place into its server, with all those that wait for the same
 * one: one by one, the thirty people of a morning would wait for minutes. Takes the turn
 * of the server itself: never call it within one. An account that is in already waits
 * for nothing. `slow`: asking again, from the place on, is all there is to do.
 */
export async function letIn({ pool, server, account: { id }, domain, target, signal }: {
  pool: Pool
  server: Server
  account: Pick<VdiServerAccount, 'id'>
  domain: Pick<DomainAccount['domain'], 'dnsName'>
  target: AgentTarget
  signal: AbortSignal
}): Promise<LetInResult> {
  const what = `accounts on server ${server.id} (VMID ${server.vmid})`
  const failed = (e: unknown): LetInResult => {
    logVdiFailure(`${what} not let in`, e)
    return { ok: false, code: 'windows_account_failed' }
  }
  const isIn = async () => (await prisma.vdiServerAccount.count({ where: { id, admittedAt: { not: null } } })) === 1

  async function ask(): Promise<LetInResult> {
    const waiting = await claimWaiting(pool.id, server.id, id)
    // Let in with somebody else while it waited, or its row is gone.
    if (!waiting) return (await isIn()) ? { ok: true } : { ok: false, code: 'slow' }
    let asked = 0
    const r = await untilAnswered(what, () => {
      asked++
      return changeServerMembers(target, { domain: domain.dnsName, add: waiting.map(({ sid, accountName }) => ({ sid, accountName })), remove: [] }, signal)
    }, signal)
    if (!r) return { ok: false, code: 'slow' }
    if (r.ok === false) {
      if (asked === 1 && NOTHING_DONE.test(r.detail)) await giveUp(waiting)
      if (!CHANNEL_DOWN.test(r.detail)) return failed(r.detail)
      traceVdiFailure(`${what}: the server does not reach its domain`, r.detail)
      return { ok: false, code: 'windows_domain_unreachable' }
    }
    for (const account of waiting) {
      const member = r.members[account.sid]
      if (member === 'there' || member === 'added') {
        if (await keepAdmitted(account, member, asked === 1)) await journal(writeAudit, pool, server, 'added', account)
        continue
      }
      await giveUp([account])
      if (member === 'refused') traceVdiFailure(`account ${account.id} on server ${server.id} (VMID ${server.vmid}) not let in`, r.refused[account.sid])
    }
    const mine = r.members[waiting[0].sid]
    if (mine === 'local_twin') return { ok: false, code: 'windows_account_local_twin' }
    return mine === 'refused' ? { ok: false, code: 'windows_account_failed' } : { ok: true }
  }

  try {
    return (await isIn()) ? { ok: true } : await inAgentTurn(server.id, signal, ask)
  } catch (e: unknown) {
    return signal.aborted ? { ok: false, code: 'slow' } : failed(e)
  }
}

/** May an opening be letting the account in right now? */
const opening = ({ heldUntil }: Pick<VdiServerAccount, 'heldUntil'>, now: Date) => heldUntil !== null && heldUntil > now

/** The accounts ProxCenter let into the server, or was about to, whose users have no right on the pool any more. */
async function rightless(poolId: string, where: Prisma.VdiServerAccountWhereInput, db: Prisma.TransactionClient = prisma) {
  const accounts = await db.vdiServerAccount.findMany({ where: { ...where, ours: true }, include: WITH_USERS, orderBy: { createdAt: 'asc' } })
  if (accounts.length === 0) return []
  const hasRight = await rightsOn(poolId, db)
  return accounts.filter(a => !hasRight(a))
}

/** Those to take out of the server now. One that an opening may be letting in is known to be in once it is, or left until that is over. */
export const accountsToTakeOut = async (poolId: string, serverId: string, except: string[], now: Date): Promise<string[]> =>
  (await rightless(poolId, { desktopId: serverId, id: { notIn: except } })).filter(a => a.admittedAt || !opening(a, now)).map(a => a.id)

/**
 * Takes the accounts without a right out of the server, by `ask`, and answers those that
 * Windows would not put out, with its code; `except`: not these. To be called in the turn
 * of the server. A session that is open goes on. Throws when Windows did not do it: all
 * is there for another try.
 *
 * An account is no longer said to be in before Windows is asked, so an opening asks for
 * it again. One whose right came back meanwhile is let in again at once.
 */
export async function takeOut({ pool, server, except, ask, audit, now }: {
  pool: Pool
  server: Server
  except: string[]
  ask: (change: Change) => ReturnType<typeof changeServerMembers>
  audit: (entry: AuditLogEntry) => Promise<unknown>
  now: () => Date
}): Promise<Record<string, string>> {
  const refused: Record<string, string> = {}
  const tell = async (change: Change): Promise<Members> => {
    const r = await ask(change)
    if (r.ok === false) throw new Error(r.detail)
    return r
  }
  const all = await accountsToTakeOut(pool.id, server.id, except, now())
  for (let i = 0; i < all.length; i += CALL_MAX) {
    const going = await withPlaces(pool.id, async tx => {
      const accounts = await rightless(pool.id, { id: { in: all.slice(i, i + CALL_MAX) } }, tx)
      await tx.vdiServerAccount.updateMany({ where: { id: { in: accounts.map(a => a.id) } }, data: { admittedAt: null } })
      return accounts
    })
    if (going.length === 0) continue
    const said = await tell({ add: [], remove: going.map(a => a.sid) })
    for (const a of going) if (a.sid in said.refused) refused[a.id] = said.refused[a.sid]
    const out = going.filter(a => !(a.id in refused))

    const { gone, back } = await withPlaces(pool.id, async tx => {
      const still = new Set((await rightless(pool.id, { id: { in: out.map(a => a.id) } }, tx)).map(a => a.id))
      const gone: typeof out = []
      for (const a of out.filter(a => still.has(a.id))) {
        const { count } = await tx.vdiServerAccount.deleteMany({ where: { id: a.id, admittedAt: null, OR: [{ heldUntil: null }, { heldUntil: { lte: now() } }] } })
        if (count === 1) gone.push(a)
      }
      // Another ProxCenter may have let one in before Windows put it out.
      await tx.vdiServerAccount.updateMany({ where: { id: { in: out.map(a => a.id) } }, data: { admittedAt: null } })
      return { gone, back: out.filter(a => !still.has(a.id)) }
    })
    for (const a of gone) await journal(audit, pool, server, 'removed', a)
    if (back.length > 0) await putBack(back, tell, now)
  }
  return refused
}

/** Whoever does not get in here does at their next opening, which tells them why not. */
async function putBack(accounts: Pick<VdiServerAccount, 'id' | 'sid' | 'accountName'>[], tell: (change: Change) => Promise<Members>, now: () => Date) {
  const { members } = await tell({ add: accounts.map(({ sid, accountName }) => ({ sid, accountName })), remove: [] })
  const isIn = accounts.filter(({ sid }) => members[sid] === 'there' || members[sid] === 'added')
  for (const { id } of isIn) await prisma.vdiServerAccount.updateMany({ where: { id }, data: { admittedAt: now() } })
}
