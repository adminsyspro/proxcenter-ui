/**
 * roadmap#285: the accounts let into the servers of a pool of applications, and taken
 * out with their rights. The rows are real; the Remote Desktop users of the server are a
 * fake group that follows the rules of the script.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { desktop, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'
import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'

const m = vi.hoisted(() => ({ change: vi.fn<(...a: any[]) => Promise<any>>(), audit: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('./windowsGuest', async io => ({ ...(await io<typeof import('./windowsGuest')>()), changeServerMembers: m.change }))

const { inAgentTurn } = await import('./agentTurns')
const { letIn, takeOut } = await import('./appAccounts')
const { _impl: clock } = await import('./desktopAddress')
const { _resetTraces } = await import('./log')

const MIN = 60_000
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MIN)
const sidOf = (n: number) => `S-1-5-21-1-2-3-${n}`
const ALICE = sidOf(1104)
const BOB = sidOf(1105)
const never = new AbortController().signal
const target = { conn: { id: 'c1' }, node: 'pve1', vmid: 28601 } as any
const DOMAIN = { name: 'Corp', dnsName: 'corp.test' }
const LOST = { ok: false, detail: 'agent_silent' }

let group: Set<string>
/** Those of the group that Windows remembers ProxCenter added. */
let ours: Set<string>
/** The local accounts of the server, and what Windows answers for those it refuses. */
let locals: Set<string>
let refuses: Map<string, string>
let log: ReturnType<typeof vi.spyOn>

async function asWindowsDoes(_target: unknown, { add, remove }: { add: { sid: string; accountName: string }[]; remove: string[] }) {
  const refused: Record<string, string> = {}
  const removed = remove.filter(sid => {
    if (!ours.has(sid)) return false
    if (refuses.has(sid)) { refused[sid] = refuses.get(sid)!; return false }
    ours.delete(sid)
    return group.delete(sid)
  })
  const members = Object.fromEntries(add.map(({ sid, accountName }) => {
    if (locals.has(accountName)) return [sid, 'local_twin']
    if (group.has(sid)) return [sid, ours.has(sid) ? 'ours' : 'there']
    if (refuses.has(sid)) { refused[sid] = refuses.get(sid)!; ours.delete(sid); return [sid, 'refused'] }
    group.add(sid)
    ours.add(sid)
    return [sid, 'added']
  }))
  return { ok: true, members, removed, refused }
}

const right = (over: Record<string, unknown> = { vdiUserId: 'alice' }, id = 'e1', appId = 'a1') => prismaTest.vdiAppEntitlement.create({ data: { id, appId, ...over } })
const noRight = (id = 'e1') => prismaTest.vdiAppEntitlement.deleteMany({ where: { id } })
/** Somebody who has just taken a place on d1, and waits to be let in. */
const waits = (id: string, sid: string, over: Record<string, unknown> = {}, vdiUserId: string | null = id) => prismaTest.vdiServerAccount.create({
  data: { id, desktopId: 'd1', poolId: 'p1', sid, accountName: id, ours: false, placeAt: new Date(), heldUntil: inMinutes(3), ...(vdiUserId && { users: { create: { vdiUserId } } }), ...over },
})
/** Somebody let in long ago, whose group says so. */
const inside = (id: string, sid: string, over: Record<string, unknown> = {}, vdiUserId: string | null = id) => {
  group.add(sid)
  ours.add(sid)
  return waits(id, sid, { ours: true, admittedAt: inMinutes(-60), placeAt: null, heldUntil: null, ...over }, vdiUserId)
}
const row = (id = 'alice') => prismaTest.vdiServerAccount.findUnique({ where: { id } })
const server = () => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id: 'd1' } })
const enter = async (id = 'alice', signal = never) => letIn({
  pool: await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } }), server: await server(), account: (await row(id)) ?? ({ id } as any), domain: DOMAIN, target, signal, audit: m.audit,
})
const change = (change: unknown) => m.change(target, change, never)
const leave = async (over: Record<string, unknown> = {}) => takeOut({
  pool: await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } }), server: await server(), except: [], reach: async () => change, audit: m.audit, ...over,
} as any)
const audited = () => m.audit.mock.calls.map(([e]) => [e.details.change, e.details.windowsAccountSid])
const said = () => log.mock.calls.flat().join('\n')

beforeEach(async () => {
  group = new Set()
  ours = new Set()
  locals = new Set()
  refuses = new Map()
  _resetTraces()
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(clock, 'sleep').mockResolvedValue(undefined)
  m.change.mockReset().mockImplementation(asWindowsDoes)
  let told = 0
  m.audit.mockReset().mockImplementation(async e => prismaTest.auditLog.create({ data: { ...e, id: `t4-${++told}`, timestamp: new Date() } }))
  await prismaTest.auditLog.deleteMany()
  await resetVdi()
  await pool({ type: 'apps' })
  await desktop('d1', 28601, 'ready', { name: 'srv-1' })
  await prismaTest.vdiApp.create({ data: { id: 'a1', poolId: 'p1', alias: 'pxc-1', name: 'Calc', path: 'C:\\calc.exe' } })
  await right()
  await right({ vdiUserId: 'bob' }, 'e2')
})
afterEach(() => {
  // A line of the log names nobody, nor a server.
  for (const text of ['alice', 'bob', 'srv-1', 'S-1-5-21']) expect(said()).not.toContain(text)
  vi.restoreAllMocks()
})

describe('letIn', () => {
  it('records the account as ours before Windows gets it, then that it is in, and tells the audit', async () => {
    await waits('alice', ALICE)
    let during: any
    m.change.mockImplementation(async (t, c) => { during = await row(); return asWindowsDoes(t, c) })
    expect(await enter()).toEqual({ ok: true })
    expect(m.change).toHaveBeenCalledExactlyOnceWith(target, { domain: 'corp.test', add: [{ sid: ALICE, accountName: 'alice' }], remove: [] }, never)
    expect(during).toMatchObject({ ours: true, admittedAt: null })
    expect(await row()).toMatchObject({ ours: true, admittedAt: expect.any(Date) })
    expect(m.audit.mock.calls).toEqual([[{
      action: 'vdi.server.account', category: 'vdi', resourceType: 'vdi_desktop', resourceId: 'd1', resourceName: 'srv-1', tenantId: 'default',
      details: { poolId: 'p1', vmid: 28601, change: 'added', windowsAccount: 'alice', windowsAccountSid: ALICE },
    }]])
  })

  it('asks nothing for an account that is in, and does not wait for the turn of the server', async () => {
    await inside('alice', ALICE)
    let end = () => {}
    const busy = inAgentTurn('d1', never, () => new Promise<void>(resolve => { end = resolve }))
    expect(await enter()).toEqual({ ok: true })
    end()
    await busy
    expect(m.change).not.toHaveBeenCalled()
  })

  it('lets three people who wait in by one question', async () => {
    await prismaTest.vdiUser.create({ data: { id: 'carol', realmId: 'r-default', tenantId: 'default', subject: 'carol', email: 'c@x.test' } })
    await right({ vdiUserId: 'carol' }, 'e3')
    await waits('alice', ALICE)
    await waits('bob', BOB)
    await waits('carol', sidOf(1106))
    expect(await Promise.all(['alice', 'bob', 'carol'].map(id => enter(id)))).toEqual(Array(3).fill({ ok: true }))
    expect(m.change).toHaveBeenCalledTimes(1)
    expect(group.size).toBe(3)
    expect(audited()).toHaveLength(3)
  })

  it('and 60 by two, 50 at most each', async () => {
    await right({ realmId: 'r-default', groupRef: 'all' }, 'e3')
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['ALL'] } })
    const ids = Array.from({ length: 60 }, (_, i) => `u${i}`)
    for (const [i, id] of ids.entries()) await waits(id, sidOf(3000 + i), {}, 'alice')
    for (const id of ids) expect(await enter(id)).toEqual({ ok: true })
    expect(m.change.mock.calls.map(c => c[1].add.length)).toEqual([50, 10])
  })

  it('takes no one along whose reservation is over, or whose rights are', async () => {
    await waits('alice', ALICE)
    await waits('bob', BOB)
    await noRight('e2')
    await waits('old', sidOf(9), { heldUntil: inMinutes(-1) }, 'alice')
    expect(await enter()).toEqual({ ok: true })
    expect([...group]).toEqual([ALICE])
    expect(await row('bob')).toMatchObject({ ours: false, admittedAt: null })
  })

  it('refuses the one with a local account of the same name, and lets the others in', async () => {
    locals.add('alice')
    refuses.set(sidOf(7), 'allow: PrincipalNotFound 0x80131500')
    await waits('alice', ALICE)
    await waits('bob', BOB)
    await waits('gone', sidOf(7), {}, 'alice')
    expect(await Promise.all([enter(), enter('bob'), enter('gone')])).toEqual([{ ok: false, code: 'windows_account_local_twin' }, { ok: true }, { ok: false, code: 'windows_account_failed' }])
    expect([...group]).toEqual([BOB])
    for (const id of ['alice', 'gone']) expect((await row(id))?.admittedAt).toBeNull()
    expect(said()).toMatch(/account gone .*d1 \(VMID 28601\).*PrincipalNotFound/)
    expect(audited()).toEqual([['added', BOB]])
  })

  /** What an administrator let in stays so, whatever ProxCenter believed meanwhile. */
  const staysTheirs = async () => {
    expect(await enter()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ ours: false, admittedAt: expect.any(Date) })
    await noRight()
    await prismaTest.vdiServerAccount.updateMany({ data: { placeAt: null, heldUntil: null } })
    await leave()
    expect([...group]).toEqual([ALICE])
    expect(m.audit).not.toHaveBeenCalled()
  }

  it.each<[string, () => Promise<unknown>]>([
    ['at once', async () => {}],
    ['after a caller who left', async () => {
      const time = new AbortController()
      m.change.mockImplementationOnce(async () => { time.abort(); throw new Error('Cancelled') })
      expect(await enter('alice', time.signal)).toEqual({ ok: false, code: 'slow' })
    }],
    ['after a silence', async () => { m.change.mockResolvedValueOnce(LOST) }],
    ['after a Windows that did not reach its domain', async () => {
      m.change.mockResolvedValueOnce({ ok: false, detail: 'channel: win32_1311 0x80131501' })
      expect(await enter()).toEqual({ ok: false, code: 'windows_domain_unreachable' })
    }],
    ['after the call of somebody else, which claimed it and was lost', async () => {
      await waits('bob', BOB)
      const time = new AbortController()
      m.change.mockImplementationOnce(async (_t, c) => { expect(c.add).toHaveLength(2); time.abort(); throw new Error('Cancelled') })
      expect(await enter('bob', time.signal)).toEqual({ ok: false, code: 'slow' })
      await prismaTest.vdiServerAccount.delete({ where: { id: 'bob' } })
    }],
    ['beside another ProxCenter that asks the same', async () => {
      m.change.mockImplementationOnce(async (t, c) => {
        // It has claimed the row as we did, and has its answer first.
        const r = await asWindowsDoes(t, c)
        await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { ours: false, admittedAt: new Date() } })
        return r
      })
    }],
  ])('knows for good the entry of an administrator, %s', async (_what, before) => {
    group.add(ALICE)
    await waits('alice', ALICE)
    await before()
    await staysTheirs()
  })

  it('knows its own again after an answer that was lost, and tells the audit once', async () => {
    await waits('alice', ALICE)
    const time = new AbortController()
    m.change.mockImplementationOnce(async (t, c) => { await asWindowsDoes(t, c); time.abort(); throw new Error('Cancelled') })
    expect(await enter('alice', time.signal)).toEqual({ ok: false, code: 'slow' })
    expect(m.audit).not.toHaveBeenCalled()
    expect(await enter()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ ours: true, admittedAt: expect.any(Date) })
    expect(audited()).toEqual([['added', ALICE]])
  })

  it('and after a silence within the same question', async () => {
    await waits('alice', ALICE)
    m.change.mockImplementationOnce(async (t, c) => { await asWindowsDoes(t, c); return LOST })
    expect(await enter()).toEqual({ ok: true })
    expect((await row())?.ours).toBe(true)
    expect(audited()).toEqual([['added', ALICE]])
  })

  it('asks again for one whose admission was forgotten: it stays ours, and is no news, with a new place too', async () => {
    await waits('alice', ALICE)
    await enter()
    await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { admittedAt: null, usedAt: null } })
    expect(await enter()).toEqual({ ok: true })
    expect(m.change).toHaveBeenCalledTimes(2)
    expect(await row()).toMatchObject({ ours: true, admittedAt: expect.any(Date) })
    expect(audited()).toEqual([['added', ALICE]])
  })

  it('says when the server does not reach its domain, in one line of the log', async () => {
    await waits('alice', ALICE)
    m.change.mockResolvedValue({ ok: false, detail: 'channel: win32_1311 0x80131501' })
    for (let i = 0; i < 3; i++) expect(await enter()).toEqual({ ok: false, code: 'windows_domain_unreachable' })
    expect(log.mock.calls.flat().filter((line: string) => line.includes('win32_1311'))).toHaveLength(1)
    expect((await row())?.admittedAt).toBeNull()
    m.change.mockResolvedValue({ ok: false, detail: 'domain: other_domain 0x80131501' })
    expect(await enter()).toEqual({ ok: false, code: 'windows_account_failed' })
    expect(said()).toContain('other_domain')
  })

  it('is slow for one that waited for its turn in vain, or whose row is gone: asking again is all there is to do', async () => {
    await waits('alice', ALICE)
    let end = () => {}
    const busy = inAgentTurn('d1', never, () => new Promise<void>(resolve => { end = resolve }))
    expect(await enter('alice', AbortSignal.timeout(50))).toEqual({ ok: false, code: 'slow' })
    end()
    await busy
    await prismaTest.vdiServerAccount.deleteMany()
    expect(await enter()).toEqual({ ok: false, code: 'slow' })
    expect(m.change).not.toHaveBeenCalled()
  })

  it('tells the audit once of an account that two ProxCenter let in together', async () => {
    await waits('alice', ALICE)
    m.change.mockImplementationOnce(async (t, c) => {
      // The other one has added it, kept it and told of it, and we find it there.
      await asWindowsDoes(t, c)
      await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { admittedAt: new Date() } })
      await m.audit({ action: 'vdi.server.account', category: 'vdi', resourceType: 'vdi_desktop', resourceId: 'd1', details: { change: 'added', windowsAccountSid: ALICE } })
      return asWindowsDoes(t, c)
    })
    expect(await enter()).toEqual({ ok: true })
    expect((await row())?.ours).toBe(true)
    expect(audited()).toEqual([['added', ALICE]])
  })
})

describe('takeOut', () => {
  it.each<[string, () => Promise<unknown>]>([
    ['whose right was withdrawn', () => noRight()],
    ['whose application was deleted', () => prismaTest.vdiApp.delete({ where: { id: 'a1' } })],
    ['whose user is disabled', () => prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { disabled: true } })],
    ['whose user is deleted', () => prismaTest.vdiUser.delete({ where: { id: 'alice' } })],
    ['whose realm is disabled', () => prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { enabled: false } })],
    ['whose realm is deleted', () => prismaTest.vdiRealm.delete({ where: { id: 'r-default' } })],
  ])('takes an account out %s, and tells the audit', async (_what, lose) => {
    await inside('alice', ALICE)
    group.add(sidOf(500))
    expect(await leave()).toEqual({})
    expect(m.change).not.toHaveBeenCalled()
    await lose()
    let during: any
    m.change.mockImplementation(async (t, c) => { during = await row(); return asWindowsDoes(t, c) })
    expect(await leave()).toEqual({})
    // An opening that comes now asks Windows.
    expect(during).toMatchObject({ admittedAt: null, ours: true })
    expect([...group]).toEqual([sidOf(500)])
    expect(await row()).toBeNull()
    expect(m.audit.mock.calls).toEqual([[expect.objectContaining({
      action: 'vdi.server.account', resourceId: 'd1', tenantId: 'default', details: { poolId: 'p1', vmid: 28601, change: 'removed', windowsAccount: 'alice', windowsAccountSid: ALICE },
    })]])
  })

  it('goes by the groups of the last sign-in, of the realm of the right', async () => {
    await noRight()
    await right({ realmId: 'r-default', groupRef: 'CN=Sales' })
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['cn=sales'] } })
    await inside('alice', ALICE)
    await leave()
    expect(await row()).not.toBeNull()
    await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { groups: ['cn=other'] } })
    await leave()
    expect(await row()).toBeNull()
  })

  it('leaves an account in while one of its users has a right, and while its application is only turned off', async () => {
    await inside('alice', ALICE)
    await prismaTest.vdiServerAccountUser.create({ data: { accountId: 'alice', vdiUserId: 'bob' } })
    await noRight()
    await prismaTest.vdiApp.update({ where: { id: 'a1' }, data: { enabled: false } })
    await leave()
    expect([...group]).toEqual([ALICE])
    // A right on another pool is none here.
    await noRight('e2')
    await pool({ id: 'p2', name: 'other', type: 'apps' })
    await prismaTest.vdiApp.create({ data: { id: 'a2', poolId: 'p2', alias: 'pxc-2', name: 'Calc', path: 'C:\\calc.exe' } })
    await right({ vdiUserId: 'alice' }, 'e3', 'a2')
    await leave()
    expect([...group]).toEqual([])
  })

  it('never takes out one that an administrator had let in, though its row says ours', async () => {
    await inside('alice', ALICE)
    ours.clear()
    await noRight()
    expect(await leave()).toEqual({})
    expect([...group]).toEqual([ALICE])
    expect(await row()).toBeNull()
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('leaves in the person whose right comes back during the removal', async () => {
    await inside('alice', ALICE)
    await noRight()
    m.change.mockImplementationOnce(async (t, c) => { const r = await asWindowsDoes(t, c); await right(); return r })
    expect(await leave()).toEqual({})
    expect([...group]).toEqual([ALICE])
    expect(await row()).toMatchObject({ ours: true, admittedAt: expect.any(Date) })
    expect(audited()).toEqual([['removed', ALICE], ['added', ALICE]])
  })

  it('and lets them in again at their opening when Windows could not take them back', async () => {
    await inside('alice', ALICE, { placeAt: new Date(), heldUntil: inMinutes(-1) })
    await noRight()
    m.change.mockImplementationOnce(async (t, c) => { const r = await asWindowsDoes(t, c); await right(); return r }).mockResolvedValueOnce(LOST)
    await expect(leave()).rejects.toThrow('agent_silent')
    expect([...group]).toEqual([])
    expect(await row()).toMatchObject({ ours: true, admittedAt: null })
    expect(await enter()).toEqual({ ok: true })
    expect([...group]).toEqual([ALICE])
  })

  it('tells of an account when it leaves Windows, though its row is kept a while, and once', async () => {
    await inside('alice', ALICE, { placeAt: new Date(), heldUntil: inMinutes(3) })
    await noRight()
    await leave()
    expect([...group]).toEqual([])
    expect(await row()).toMatchObject({ admittedAt: null })
    expect(audited()).toEqual([['removed', ALICE]])
    await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { heldUntil: inMinutes(-1) } })
    await leave()
    expect(await row()).toBeNull()
    expect(audited()).toEqual([['removed', ALICE]])
  })

  it('tells of one whose removal gave no answer, once it is known', async () => {
    await waits('alice', ALICE)
    await enter()
    await noRight()
    await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { heldUntil: inMinutes(-1) } })
    m.change.mockImplementationOnce(async (t, c) => { await asWindowsDoes(t, c); return LOST })
    await expect(leave()).rejects.toThrow('agent_silent')
    expect(audited()).toEqual([['added', ALICE]])
    await leave()
    expect(audited()).toEqual([['added', ALICE], ['removed', ALICE]])
  })

  it('asks before each question whether it still may, and leaves the rest as it is', async () => {
    for (let i = 0; i < 60; i++) await inside(`u${i}`, sidOf(3000 + i), {}, null)
    const reach = vi.fn<() => Promise<any>>().mockResolvedValueOnce(change).mockResolvedValue(null)
    expect(await leave({ reach })).toEqual({})
    expect(m.change).toHaveBeenCalledTimes(1)
    expect(await prismaTest.vdiServerAccount.count({ where: { admittedAt: { not: null } } })).toBe(10)
    await prismaTest.vdiServerAccount.deleteMany()
    // The same for one to be put back.
    await inside('alice', ALICE)
    await noRight()
    m.change.mockReset().mockImplementationOnce(async (t, c) => { const r = await asWindowsDoes(t, c); await right(); return r })
    await leave({ reach: vi.fn<() => Promise<any>>().mockResolvedValueOnce(change).mockResolvedValue(null) })
    expect(m.change).toHaveBeenCalledTimes(1)
    expect(await row()).toMatchObject({ admittedAt: null })
  })

  it('keeps the row while an opening may be under way, elsewhere too: the account it lets in goes later', async () => {
    await waits('alice', ALICE)
    // Another ProxCenter asks Windows, and the right goes meanwhile.
    m.change.mockImplementationOnce(async (t, c) => {
      await noRight()
      await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { admittedAt: new Date() } })
      await leave()
      expect(await row()).toMatchObject({ ours: true, admittedAt: null })
      return asWindowsDoes(t, c)
    })
    expect(await enter()).toEqual({ ok: true })
    expect([...group]).toEqual([ALICE])
    await prismaTest.vdiServerAccount.update({ where: { id: 'alice' }, data: { heldUntil: inMinutes(-1) } })
    await leave()
    expect([...group]).toEqual([])
    expect(await row()).toBeNull()
    expect(audited()).toEqual([['added', ALICE], ['removed', ALICE]])
  })

  it('ends as the rights say when an opening, a removal and a change of the rights come together', async () => {
    for (let i = 0; i < 10; i++) {
      await prismaTest.vdiServerAccount.deleteMany()
      group.clear()
      ours.clear()
      await inside('alice', ALICE, { placeAt: new Date(), heldUntil: inMinutes(3) })
      await noRight()
      m.change.mockImplementation(async (t, c) => { await new Promise(r => setTimeout(r, 5)); return asWindowsDoes(t, c) })
      const removal = inAgentTurn('d1', never, () => leave())
      await Promise.all([removal, new Promise(r => setTimeout(r, i)).then(() => right()).then(() => enter())])
      // In Windows, or not said to be: the next opening asks.
      const now = await row()
      expect(now).not.toBeNull()
      expect(group.has(ALICE)).toBe(now!.admittedAt !== null)
      expect(await enter()).toEqual({ ok: true })
      expect([...group]).toEqual([ALICE])
      await noRight()
    }
  })

  it('answers those that Windows would not put out, whose row stays, and leaves them alone when told', async () => {
    await inside('alice', ALICE)
    await inside('bob', BOB)
    await noRight()
    await noRight('e2')
    refuses.set(ALICE, 'remove: AccessDenied 0x80070005')
    expect(await leave()).toEqual({ alice: 'remove: AccessDenied 0x80070005' })
    expect(await row()).toMatchObject({ ours: true, admittedAt: null })
    expect(await row('bob')).toBeNull()
    m.change.mockClear()
    expect(await leave({ except: ['alice'] })).toEqual({})
    expect(m.change).not.toHaveBeenCalled()
    refuses.clear()
    expect(await leave()).toEqual({})
    expect(await row()).toBeNull()
  })

  it('fails when Windows says nothing, with nothing lost', async () => {
    await inside('alice', ALICE)
    await noRight()
    m.change.mockResolvedValueOnce(LOST)
    await expect(leave()).rejects.toThrow('agent_silent')
    expect(await row()).toMatchObject({ ours: true, admittedAt: null })
    expect(m.audit).not.toHaveBeenCalled()
    await leave()
    expect(await row()).toBeNull()
  })

  it('takes 60 out by two questions', async () => {
    for (let i = 0; i < 60; i++) await inside(`u${i}`, sidOf(3000 + i), {}, null)
    await leave()
    expect(m.change.mock.calls.map(c => c[1].remove.length)).toEqual([50, 10])
    expect(await prismaTest.vdiServerAccount.count()).toBe(0)
  })
})
