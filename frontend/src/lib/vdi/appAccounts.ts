/**
 * The domain accounts that may open a session on the servers of a pool of applications
 * (roadmap#285): members of their Remote Desktop users. ProxCenter lets a person in at
 * their first opening, and takes them out once nobody who uses that account has a right
 * on the pool. `admittedAt` says that Windows has it, so that nothing is asked again.
 * Which entries are ProxCenter's, Windows remembers (CHANGE_SERVER_MEMBERS_SCRIPT): `ours`
 * follows its word, and one of an administrator is never put out, whatever a row says.
 *
 * Both are done in the turn of the server. With two ProxCenter, what was read is read
 * again under the lock of the places (appPlaces.ts), and a row stays for as long as an
 * opening may be letting its account in: an account without a row would never leave.
 */
import type { Prisma, VdiDesktop, VdiPool, VdiServerAccount } from '@prisma/client'

import type { AuditLogEntry } from '@/lib/audit'
import { prisma } from '@/lib/db/prisma'
import type { AgentTarget } from '@/lib/guestFileRestore/writers/agent'

import { inAgentTurn } from './agentTurns'
import { withPlaces } from './appPlaces'
import { databaseNow } from './databaseClock'
import type { DomainAccount, LetInResult } from './domainAccount'
import { names } from './entitlements'
import { logVdiFailure, traceVdiFailure } from './log'
import { untilAnswered } from './windowsAccount'
import { CALL_MAX, changeServerMembers, CHANNEL_DOWN, type ServerMember } from './windowsGuest'

type Pool = Pick<VdiPool, 'id' | 'tenantId'>
type Server = Pick<VdiDesktop, 'id' | 'vmid' | 'name'>
type Change = Omit<Parameters<typeof changeServerMembers>[1], 'domain'>
export type Ask = (change: Change) => ReturnType<typeof changeServerMembers>
type Account = Pick<VdiServerAccount, 'id' | 'sid' | 'accountName'>
type Audit = (entry: AuditLogEntry) => Promise<unknown>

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

const CHANGED = { action: 'vdi.server.account', resourceType: 'vdi_desktop' } as const

/** Was the audit last told that the account is in the server? */
async function toldIn(serverId: string, sid: string): Promise<boolean> {
  const last = await prisma.auditLog.findFirst({ where: { ...CHANGED, resourceId: serverId, details: { path: ['windowsAccountSid'], equals: sid } }, orderBy: { timestamp: 'desc' }, select: { details: true } })
  return (last?.details as { change?: unknown } | null | undefined)?.change === 'added'
}

/**
 * Tells the audit of an account that is in the server now, or out of it. `news`: Windows
 * did it just now. If not, it may have done it for a call whose answer was lost: that is
 * told unless it was. Never throws: what was done in Windows is done.
 */
async function journal(audit: Audit, pool: Pool, server: Server, change: 'added' | 'removed', { id, sid, accountName }: Account, news: boolean) {
  try {
    if (!news && (await toldIn(server.id, sid)) === (change === 'added')) return
    await audit({
      ...CHANGED, category: 'vdi', resourceId: server.id, resourceName: server.name, tenantId: pool.tenantId,
      details: { poolId: pool.id, vmid: server.vmid, change, windowsAccount: accountName, windowsAccountSid: sid },
    })
  } catch (e) {
    logVdiFailure(`audit vdi.server.account of account ${id} not written`, e)
  }
}

/**
 * The accounts to let in with `accountId`, itself first: those of the server whose
 * opening is under way. They are recorded as ours before Windows is asked: an answer that
 * is lost leaves nobody in whom ProxCenter would not try to take out. Null when
 * `accountId` does not wait.
 */
const claimWaiting = (poolId: string, serverId: string, accountId: string) => withPlaces(poolId, async tx => {
  const rows = await tx.vdiServerAccount.findMany({
    where: { desktopId: serverId, admittedAt: null, OR: [{ id: accountId }, { placeAt: { not: null }, heldUntil: { gt: await databaseNow(tx) } }] },
    include: WITH_USERS, orderBy: { heldUntil: 'asc' },
  })
  const first = rows.find(a => a.id === accountId)
  if (!first) return null
  const hasRight = await rightsOn(poolId, tx)
  const waiting = [first, ...rows.filter(a => a !== first && hasRight(a))].slice(0, CALL_MAX)
  await tx.vdiServerAccount.updateMany({ where: { id: { in: waiting.map(a => a.id) } }, data: { ours: true } })
  return waiting
})

/** Keeps what Windows said of an account it was asked to let in. False when it is not in. */
async function keep(audit: Audit, pool: Pool, server: Server, account: Account, member: ServerMember): Promise<boolean> {
  if (member === 'local_twin' || member === 'refused') return false
  const ours = member !== 'there'
  await prisma.vdiServerAccount.updateMany({ where: { id: account.id }, data: { ours, admittedAt: new Date() } })
  if (ours) await journal(audit, pool, server, 'added', account, member === 'added')
  return true
}

const toAdd = (accounts: Account[]) => accounts.map(({ sid, accountName }) => ({ sid, accountName }))

/**
 * Lets the account of a place into its server, with all those that wait for the same
 * one: one by one, the thirty people of a morning would wait for minutes. Takes the turn
 * of the server itself: never call it within one. An account that is in already waits
 * for nothing. `slow`: asking again, from the place on, is all there is to do.
 *
 * `audit` writes in the name of whoever asks, also about those let in along with them.
 */
export async function letIn({ pool, server, account: { id }, domain, target, signal, audit }: {
  pool: Pool
  server: Server
  account: Pick<VdiServerAccount, 'id'>
  domain: Pick<DomainAccount['domain'], 'dnsName'>
  target: AgentTarget
  signal: AbortSignal
  audit: Audit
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
    const r = await untilAnswered(what, () => changeServerMembers(target, { domain: domain.dnsName, add: toAdd(waiting), remove: [] }, signal), signal)
    if (!r) return { ok: false, code: 'slow' }
    if (r.ok === false) {
      if (!CHANNEL_DOWN.test(r.detail)) return failed(r.detail)
      traceVdiFailure(`${what}: the server does not reach its domain`, r.detail)
      return { ok: false, code: 'windows_domain_unreachable' }
    }
    for (const account of waiting) {
      await keep(audit, pool, server, account, r.members[account.sid])
      if (account.sid in r.refused) traceVdiFailure(`account ${account.id} on server ${server.id} (VMID ${server.vmid}) not let in`, r.refused[account.sid])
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
export async function accountsToTakeOut(poolId: string, serverId: string, except: string[]): Promise<string[]> {
  const accounts = await rightless(poolId, { desktopId: serverId, id: { notIn: except } })
  if (accounts.length === 0) return []
  const now = await databaseNow()
  return accounts.filter(a => a.admittedAt || !opening(a, now)).map(a => a.id)
}

/**
 * Takes the accounts without a right out of the server, and answers those that Windows
 * would not put out, with its code; `except`: not these. To be called in the turn of the
 * server. A session that is open goes on. Throws when Windows did not do it: all is there
 * for another try.
 *
 * `reach` gives the way to ask Windows, or null when nothing may be asked of the server any
 * more: with many accounts, much can happen between two questions.
 *
 * An account is no longer said to be in before Windows is asked, so an opening asks for
 * it again. One whose right came back meanwhile is let in again at once.
 */
export async function takeOut({ pool, server, except, reach, audit }: {
  pool: Pool
  server: Server
  except: string[]
  reach: () => Promise<Ask | null>
  audit: Audit
}): Promise<Record<string, string>> {
  const refused: Record<string, string> = {}
  const answered = async (asked: ReturnType<Ask>) => {
    const r = await asked
    if (r.ok === false) throw new Error(r.detail)
    return r
  }
  const all = await accountsToTakeOut(pool.id, server.id, except)
  for (let i = 0; i < all.length; i += CALL_MAX) {
    const ask = await reach()
    if (!ask) break
    const going = await withPlaces(pool.id, async tx => {
      const accounts = await rightless(pool.id, { id: { in: all.slice(i, i + CALL_MAX) } }, tx)
      await tx.vdiServerAccount.updateMany({ where: { id: { in: accounts.map(a => a.id) } }, data: { admittedAt: null } })
      return accounts
    })
    if (going.length === 0) continue
    const said = await answered(ask({ add: [], remove: going.map(a => a.sid) }))
    for (const a of going) if (a.sid in said.refused) refused[a.id] = said.refused[a.sid]
    const out = going.filter(a => !(a.id in refused))
    for (const a of out) await journal(audit, pool, server, 'removed', a, said.removed.includes(a.sid))

    const back = await forget(pool.id, out)
    if (back.length === 0) continue
    const askBack = await reach()
    if (!askBack) break
    // Whoever does not get in here does at their next opening, which tells them why not.
    const { members } = await answered(askBack({ add: toAdd(back), remove: [] }))
    for (const a of back) await keep(audit, pool, server, a, members[a.sid])
  }
  return refused
}

/**
 * Deletes the rows of accounts that are out of Windows, but for those an opening may be
 * letting in: another ProxCenter may be asking for it. Answers those whose right is back.
 */
const forget = (poolId: string, out: Account[]) => withPlaces(poolId, async tx => {
  const ids = out.map(a => a.id)
  const still = (await rightless(poolId, { id: { in: ids } }, tx)).map(a => a.id)
  await tx.vdiServerAccount.deleteMany({ where: { id: { in: still }, admittedAt: null, OR: [{ heldUntil: null }, { heldUntil: { lte: await databaseNow(tx) } }] } })
  // Let in by the other one before Windows put it out, maybe.
  await tx.vdiServerAccount.updateMany({ where: { id: { in: ids } }, data: { admittedAt: null } })
  return out.filter(a => !still.includes(a.id))
})
