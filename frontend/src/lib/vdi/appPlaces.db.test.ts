/**
 * roadmap#285: the places of the people on the servers of a pool of applications.
 * The rows are real, and so is what happens at once: each caller has a transaction of
 * its own in the test database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { desktop, pool, resetVdi } from '@/app/api/v1/vdi/__tests__/vdiFixtures'
import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))

vi.mock('@/lib/audit', () => ({ audit: vi.fn(async () => 'a') }))

const { appDigest } = await import('./apps')
const { appsThatOpen, dropPlacesOf, forgetAdmission, freeUnused, lockPlaces, markUsed, settlePlaces, takePlace, withPlaces } = await import('./appPlaces')
const { ABANDON_TX, abandonVdiPools } = await import('./abandonPools')
const { forgetComputers } = await import('./forgetComputers')
const { endDuringOpening, waitingFor } = await import('./__tests__/heldRows')

const MIN = 60_000
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN)
const sidOf = (n: number) => `S-1-5-21-1-2-3-${n}`
const ALICE = { sid: sidOf(1104), accountName: 'alice', vdiUserId: 'alice' }
const BOB = { sid: sidOf(1105), accountName: 'bob', vdiUserId: 'bob' }
const POOL = { id: 'p1' }
const CALC = { alias: 'pxc-000000000001', name: 'Calc', path: 'C:\\calc.exe', args: null }
const HELD = { [CALC.alias]: { digest: appDigest(CALC), present: true }, written: 1 }

const session = (sid: string, id = 2) => ({ id, sid, account: 'CORP\\somebody', connected: true })
const info = (sids: string[] = [], over = {}) => ({ sessions: sids.map(session), trialDays: 90, roleInService: true, overridden: [], welcomeMessage: false, ...over })
/** Ready, seen a moment ago with `sids` on it, and holding Calc. */
const server = (n: number, over: Record<string, unknown> = {}, sids: string[] = []) =>
  desktop(`d${n}`, 28600 + n, 'ready', { name: `srv-${n}`, rdpCertFingerprint: 'sha256:x', serverInfo: info(sids), serverSeenAt: ago(0.5), publishedApps: HELD, ...over })
const change = (id: string, data: Record<string, unknown>) => prismaTest.vdiDesktop.update({ where: { id }, data })
const app = () => prismaTest.vdiApp.findUniqueOrThrow({ where: { id: 'a1' } })
const open = async (person = ALICE, more: Record<string, unknown> = {}) => takePlace({ pool: POOL, person, app: await app(), ...more })
const resume = (person = ALICE) => takePlace({ pool: POOL, person, app: null })
/** The server it answers, or the code. */
const told = (r: Awaited<ReturnType<typeof takePlace>>) => (r.ok === true ? r.server.id : r.code)
const places = async () => (await prismaTest.vdiServerAccount.findMany({ where: { placeAt: { not: null } }, orderBy: [{ desktopId: 'asc' }, { sid: 'asc' }] })).map(a => [a.desktopId, a.sid])
const account = (desktopId: string, sid = ALICE.sid, over: Record<string, unknown> = {}) =>
  prismaTest.vdiServerAccount.create({ data: { id: `${desktopId}:${sid}`, desktopId, poolId: 'p1', sid, accountName: 'x', ours: true, admittedAt: ago(60), ...over } })
/** A place whose reservation ended `minutes` ago, and that was used. */
const placed = (desktopId: string, sid = ALICE.sid, over: Record<string, unknown> = {}, minutes = 10) =>
  account(desktopId, sid, { placeAt: ago(60), heldUntil: ago(minutes), usedAt: ago(59), ...over })
const row = (id: string) => prismaTest.vdiServerAccount.findUniqueOrThrow({ where: { id } })
const settle = async (id: string, sids: string[], askedAt = new Date()) => settlePlaces(await prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id } }), sids.map(session), askedAt)

beforeEach(async () => {
  await resetVdi()
  await pool({ type: 'apps', sessionsPerServer: 9 })
  await prismaTest.vdiApp.create({ data: { id: 'a1', poolId: 'p1', ...CALC } })
})

describe('takePlace, at once', () => {
  const crowd = (n: number) => Array.from({ length: n }, (_, i) => ({ sid: sidOf(2000 + i), accountName: `u${i}`, vdiUserId: 'alice' }))

  it('gives 9 places to 10 people, and tells the last one that it is full', async () => {
    await server(1)
    const said = (await Promise.all(crowd(10).map(p => open(p)))).map(told)
    expect(said.toSorted()).toEqual(['apps_full', ...Array(9).fill('d1')])
    expect(await places()).toHaveLength(9)
  })

  it('spreads people who come together, one never too many on a server', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { sessionsPerServer: 2 } })
    await server(1)
    await server(2)
    const said = (await Promise.all(crowd(5).map(p => open(p)))).map(told)
    expect(said.toSorted()).toEqual(['apps_full', 'd1', 'd1', 'd2', 'd2'])
  })

  it('gives one place to a person who comes by two realms, from two devices', async () => {
    await prismaTest.vdiRealm.create({ data: { id: 'r-sso', tenantId: 'default', kind: 'oidc', name: 'sso' } })
    await prismaTest.vdiUser.create({ data: { id: 'alice-sso', realmId: 'r-sso', tenantId: 'default', subject: 'x', email: 'alice@x.test' } })
    for (const n of [1, 2, 3]) await server(n)
    const said = await Promise.all(['alice', 'alice-sso', 'alice', 'alice-sso'].map(vdiUserId => open({ ...ALICE, vdiUserId })))
    expect(new Set(said.map(told)).size).toBe(1)
    expect(await places()).toHaveLength(1)
    expect((await prismaTest.vdiServerAccountUser.findMany({ orderBy: { vdiUserId: 'asc' } })).map(u => u.vdiUserId)).toEqual(['alice', 'alice-sso'])
  })
})

describe('takePlace, for somebody new', () => {
  it('reserves the place for 3 minutes, and says nothing yet of what Windows was asked', async () => {
    await server(1)
    const r = await open()
    if (r.ok === false) throw new Error(r.code)
    expect(r.server).toMatchObject({ id: 'd1', vmid: 28601, rdpCertFingerprint: 'sha256:x' })
    expect(r.account).toMatchObject({ desktopId: 'd1', poolId: 'p1', sid: ALICE.sid, accountName: 'alice', ours: false, admittedAt: null, usedAt: null })
    const left = r.account.heldUntil!.getTime() - Date.now()
    expect(left).toBeGreaterThan(2.9 * MIN)
    expect(left).toBeLessThanOrEqual(3 * MIN)
  })

  it('keeps what is known of an account that was there before', async () => {
    await server(1)
    await account('d1', ALICE.sid, { usedAt: ago(500) })
    const r = await open()
    expect(r).toMatchObject({ ok: true, account: { accountName: 'alice', ours: true, admittedAt: expect.any(Date), usedAt: null } })
  })

  it('takes a server that hangs last: it shows nobody', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { sessionsPerServer: 3 } })
    await server(1, { serverSeenAt: ago(6) })
    await server(2, {}, [sidOf(1), sidOf(2)])
    expect(told(await open())).toBe('d2')
    expect(told(await open(BOB))).toBe('d1')
  })

  it('takes the one with fewer people really there, with or without a place, each counted once, then the first by name', async () => {
    await server(1, {}, [sidOf(1), sidOf(2)])
    // One person who has a place and was seen, and one who is only on the way.
    await server(2, {}, [sidOf(3)])
    await placed('d2', sidOf(3))
    await server(3, { name: 'srv-0' }, [])
    await placed('d3', sidOf(4), { heldUntil: ago(-3), usedAt: null })
    expect(told(await open())).toBe('d3')
    expect(told(await open(BOB))).toBe('d2')
  })

  it('counts those who are signed in without a place as full, but not the person who asks', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { sessionsPerServer: 1 } })
    await server(1, {}, [ALICE.sid])
    expect(told(await open(BOB))).toBe('apps_full')
    expect(told(await open())).toBe('d1')
  })

  it('takes 10 people on a server when the pool does not say how many', async () => {
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { sessionsPerServer: null } })
    await server(1, {}, Array.from({ length: 9 }, (_, i) => sidOf(i + 1)))
    expect(told(await open())).toBe('d1')
    expect(told(await open(BOB))).toBe('apps_full')
  })

  it('goes elsewhere than the server it is told to avoid', async () => {
    await server(1)
    expect(told(await open(ALICE, { except: 'd1' }))).toBe('apps_unavailable')
    await server(2, { serverSeenAt: ago(60) })
    expect(told(await open(ALICE, { except: 'd1' }))).toBe('d2')
  })

  const FULL = Array.from({ length: 9 }, (_, i) => sidOf(i + 1))
  it.each([
    ['apps_unavailable', 'no server', []],
    ['apps_unavailable', 'a server in error', [{ state: 'error', error: 'vm_missing' }]],
    ['apps_unavailable', 'a server in maintenance', [{ maintenanceAt: ago(1) }]],
    ['apps_unavailable', 'a server never looked at', [{ serverInfo: null, serverSeenAt: null }]],
    ['apps_unavailable', 'a server without its role', [{ serverInfo: info([], { roleInService: false }) }]],
    ['apps_full', 'one full, and one without the application', [{ serverInfo: info(FULL) }, { publishedApps: null }]],
    ['app_not_ready', 'one without the application', [{ publishedApps: null }, { state: 'deleting' }]],
    ['app_not_ready', 'one that has not its program', [{ publishedApps: { [CALC.alias]: { digest: appDigest(CALC), present: false } } }]],
    ['app_not_ready', 'one that has another version', [{ publishedApps: { [CALC.alias]: { digest: 'old', present: true } } }]],
  ])('says %s with %s', async (code, _what, servers) => {
    for (const [i, over] of servers.entries()) await server(i + 1, over)
    expect(await open()).toEqual({ ok: false, code })
    expect(await prismaTest.vdiServerAccount.count()).toBe(0)
  })

  it('does not resume what is not there', async () => {
    await server(1)
    expect(told(await resume())).toBe('signed_out')
  })
})

describe('appsThatOpen, which says beforehand what takePlace would', () => {
  const user = (id: string) => prismaTest.vdiUser.findUniqueOrThrow({ where: { id } })
  const opens = async (id = 'alice') => (await appsThatOpen([await app()], await user(id))).has('a1')
  const linked = { users: { create: { vdiUserId: 'alice' } } }

  it.each([
    ['is open', {}],
    ['has not answered for a while', { serverSeenAt: ago(60) }],
    ['is in maintenance', { maintenanceAt: ago(1) }],
    ['was never looked at', { serverInfo: null, serverSeenAt: null }],
    ['lost its role', { serverInfo: info([], { roleInService: false }) }],
    ['is in error', { state: 'error', error: 'vm_missing' }],
    ['is being destroyed', { state: 'deleting' }],
    ['has another version', { publishedApps: { [CALC.alias]: { digest: 'old', present: true } } }],
    ['has not its program', { publishedApps: { [CALC.alias]: { digest: appDigest(CALC), present: false } } }],
  ])('agrees for somebody new when the server %s', async (_what, over) => {
    await server(1, over)
    const said = await opens()
    expect(await prismaTest.vdiServerAccount.count()).toBe(0)
    expect(said).toBe((await open()).ok)
  })

  it.each([
    ['a place they used', () => placed('d1', ALICE.sid, linked)],
    ['a place that opened nothing yet', () => placed('d1', ALICE.sid, { ...linked, usedAt: null }, -1)],
    ['their session in its last look, their place lost', async () => { await account('d1', ALICE.sid, linked); await change('d1', { serverInfo: info([ALICE.sid]) }) }],
    ['a place taken by another realm, their own account being elsewhere', async () => { await placed('d1'); await server(2, { state: 'deleting' }); await account('d2', ALICE.sid, linked) }],
    ['an account and nothing more', () => account('d1', ALICE.sid, linked)],
    ['a reservation on it while it says nothing', async () => { await placed('d1', ALICE.sid, { ...linked, usedAt: null }, -1); await change('d1', { serverSeenAt: ago(6) }) }],
    ['a place on it while its VM is missing', async () => { await placed('d1', ALICE.sid, linked); await change('d1', { state: 'error', error: 'vm_missing' }) }],
    ['a place on it, which lacks the application', async () => { await placed('d1', ALICE.sid, linked); await change('d1', { publishedApps: null }) }],
  ])('agrees on a server in maintenance for somebody with %s, and for the others', async (_what, given) => {
    await server(1, { maintenanceAt: ago(5), rdpCertFingerprint: 'sha256:x' })
    await given()
    const before = await prismaTest.vdiServerAccount.findMany({ orderBy: { id: 'asc' } })
    const said = [await opens(), await opens('bob')]
    expect(await prismaTest.vdiServerAccount.findMany({ orderBy: { id: 'asc' } })).toEqual(before)
    expect(said).toEqual([(await open()).ok, false])
  })

  it('leaves the places apart: a pool that is full is still open', async () => {
    await server(1, {}, Array.from({ length: 9 }, (_, i) => sidOf(i + 1)))
    expect(await opens()).toBe(true)
    expect(told(await open())).toBe('apps_full')
  })

  it('goes by the servers of the pool of each application', async () => {
    await pool({ id: 'p2', name: 'other', type: 'apps' })
    const paint = { ...CALC, alias: 'pxc-000000000002', name: 'Paint' }
    await prismaTest.vdiApp.create({ data: { id: 'a2', poolId: 'p2', ...paint } })
    const publishedApps = { ...HELD, [paint.alias]: { digest: appDigest(paint), present: true } }
    await server(1, { maintenanceAt: ago(1), publishedApps })
    await server(2, { poolId: 'p2', publishedApps })
    expect([...(await appsThatOpen(await prismaTest.vdiApp.findMany(), await user('alice')))]).toEqual(['a2'])
  })

  describe('with their own server and another that is open', () => {
    beforeEach(async () => {
      await server(1, { rdpCertFingerprint: 'sha256:x' })
      await server(2)
    })

    it.each([
      ['a place on it', () => placed('d1', ALICE.sid, linked)],
      ['their session in its last look', async () => { await account('d1', ALICE.sid, linked); await change('d1', { serverInfo: info([ALICE.sid]) }) }],
    ])('is not ready while it is missing, for somebody with %s, and is for the others', async (_what, given) => {
      await given()
      await change('d1', { state: 'error', error: 'vm_missing' })
      expect([await opens(), await opens('bob')]).toEqual([false, true])
      expect([told(await open()), told(await open(BOB))]).toEqual(['apps_unavailable', 'd2'])
      await change('d1', { state: 'ready', error: null })
      expect(await opens()).toBe(true)
    })

    it('stays ready when it only lacks the application: the opening may move them, if it is off', async () => {
      await placed('d1', ALICE.sid, linked)
      await change('d1', { publishedApps: null, maintenanceAt: ago(1) })
      expect(await opens()).toBe(true)
      expect(told(await open())).toBe('app_not_ready')
      await dropPlacesOf('d1')
      expect(told(await open(ALICE, { except: 'd1' }))).toBe('d2')
    })
  })

  describe('for somebody at work on a server in maintenance whose account there is not linked to them', () => {
    const SSO = { ...ALICE, vdiUserId: 'alice-sso' }
    const sso = async (email: string, realmId = 'r-sso', tenantId = 'default') => {
      if (realmId === 'r-sso') await prismaTest.vdiRealm.create({ data: { id: 'r-sso', tenantId: 'default', kind: 'oidc', name: 'sso', emailsVerified: true } })
      await prismaTest.vdiUser.create({ data: { id: 'alice-sso', realmId, tenantId, subject: 'kc-1', email, emailVerified: true } })
    }
    beforeEach(() => server(1, { maintenanceAt: ago(5) }))

    it.each(['alice@x.test', 'Alice@X.test'])('knows them by their address in the tenant: %s', async email => {
      await sso(email)
      await placed('d1', ALICE.sid, linked)
      expect(await opens('alice-sso')).toBe(true)
      expect(told(await open(SSO))).toBe('d1')
    })

    it('compares the addresses as the directory does, accents included', async () => {
      await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email: 'H\u00c9l\u00e8ne@x.test' } })
      await sso('he\u0301le\u0300ne@x.test')
      await prismaTest.vdiUser.update({ where: { id: 'bob' }, data: { email: 'helene@x.test' } })
      await placed('d1', ALICE.sid, linked)
      expect([await opens('alice-sso'), await opens('bob')]).toEqual([true, false])
    })

    it('takes nobody for them whose address may not be believed', async () => {
      await sso('alice@x.test')
      await placed('d1', ALICE.sid, linked)
      const believe = async (first: boolean, second: boolean) => {
        await prismaTest.vdiRealm.update({ where: { id: 'r-default' }, data: { emailsVerified: first } })
        await prismaTest.vdiRealm.update({ where: { id: 'r-sso' }, data: { emailsVerified: second } })
        return opens('alice-sso')
      }
      // Somebody who gave themselves the address of alice learns nothing of where alice is.
      expect([await believe(false, false), await believe(true, false), await believe(false, true)]).toEqual([false, false, true])
      await prismaTest.vdiUser.update({ where: { id: 'alice-sso' }, data: { emailVerified: false } })
      expect(await opens('alice-sso')).toBe(false)
    })

    it('does not take for them somebody of another tenant with the same address', async () => {
      await sso('alice@x.test', 'r-msp', 'msp')
      await placed('d1', ALICE.sid, linked)
      expect(await opens('alice-sso')).toBe(false)
    })

    it.each(['', '  '])('takes nobody for them without an address: "%s"', async email => {
      await sso(email)
      await prismaTest.vdiUser.update({ where: { id: 'alice' }, data: { email } })
      await placed('d1', ALICE.sid, linked)
      expect(await opens('alice-sso')).toBe(false)
    })

    it('knows them by their account in another pool', async () => {
      await pool({ id: 'p2', name: 'other', type: 'apps' })
      await server(2, { poolId: 'p2' })
      await account('d2', ALICE.sid, { ...linked, poolId: 'p2' })
      await change('d1', { serverInfo: info([ALICE.sid]) })
      expect([await opens(), await opens('bob')]).toEqual([true, false])
      expect(told(await open())).toBe('d1')
    })

    it('knows them by their open session, its account deleted, and not by one that ended', async () => {
      await change('d1', { serverInfo: info([ALICE.sid]) })
      await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp' } })
      expect([await opens(), await opens('bob')]).toEqual([true, false])
      await prismaTest.vdiSession.update({ where: { id: 's1' }, data: { endedAt: new Date() } })
      expect(await opens()).toBe(false)
      expect(told(await open())).toBe('d1')
    })
  })

  it('never reads a password, nor what else it has no use for', async () => {
    await server(1, { maintenanceAt: ago(5), windowsPasswordEnc: 'enc' })
    await placed('d1', ALICE.sid, linked)
    const reads = [vi.spyOn(prismaTest.vdiDesktop, 'findMany'), vi.spyOn(prismaTest.vdiServerAccount, 'findMany')]
    expect(await opens()).toBe(true)
    const read = JSON.stringify(await Promise.all(reads.flatMap(spy => spy.mock.results.map(r => r.value))))
    reads.forEach(spy => spy.mockRestore())
    expect(read).toContain('serverInfo')
    expect(read).not.toMatch(/windowsPasswordEnc|machineSid|vmid/)
  })
})

describe('takePlace, for a place that has opened nothing yet', () => {
  it.each([
    ['answers', {}],
    ['has said nothing for a while', { serverSeenAt: ago(6) }],
    ['is missing', { state: 'error', error: 'vm_missing' }],
  ])('has nothing to resume on a server that %s, and leaves the reservation to the opening under way', async (_what, over) => {
    await server(1, over)
    await placed('d1', ALICE.sid, { usedAt: null }, -1)
    const before = await row(`d1:${ALICE.sid}`)
    expect(await resume()).toEqual({ ok: false, code: 'signed_out' })
    expect(await row(`d1:${ALICE.sid}`)).toEqual(before)
  })

  it.each([
    ['the places that are over are cleared', 'vdiServerAccount', 'updateMany'],
    ['the servers are read', 'vdiDesktop', 'findMany'],
  ])('is judged once: it stays theirs when the last look of its server gets old while %s', async (_what, table, call) => {
    await server(1, { serverSeenAt: ago(4.9) })
    await server(2)
    await placed('d1', ALICE.sid, { usedAt: null }, -1)
    let later = 0
    const real = { now: Date.now, transaction: prismaTest.$transaction.bind(prismaTest) as any }
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real.now() + later)
    // A minute goes by there, once the place was found to stand.
    const slow = (rows: any) => new Proxy(rows, { get: (all, name) => (name === call ? (args: any) => { later = MIN; return all[name](args) } : all[name]) })
    const transaction = vi.spyOn(prismaTest, '$transaction').mockImplementationOnce(((work: any) => real.transaction((tx: any) => work(new Proxy(tx, { get: (all, name) => (name === table ? slow(all[name]) : all[name]) })))) as any)
    try {
      expect(told(await open())).toBe('d1')
      expect(later).toBe(MIN)
    } finally {
      clock.mockRestore()
      transaction.mockRestore()
    }
    expect(await places()).toEqual([['d1', ALICE.sid]])
  })

  it('is given up for a server to avoid, and kept once it was used', async () => {
    await server(1)
    await server(2, {}, [sidOf(1)])
    expect(told(await open())).toBe('d1')
    expect(told(await open(ALICE, { except: 'd1' }))).toBe('d2')
    expect(await places()).toEqual([['d2', ALICE.sid]])
    await prismaTest.vdiServerAccount.updateMany({ data: { usedAt: new Date() } })
    expect(told(await open(ALICE, { except: 'd2' }))).toBe('d2')
  })
})

describe('takePlace, for somebody who has one', () => {
  it.each([
    ['full', { serverInfo: info(Array.from({ length: 20 }, (_, i) => sidOf(i + 1))) }],
    ['in maintenance', { maintenanceAt: ago(5) }],
    ['silent', { serverSeenAt: ago(60) }],
  ])('gives it back on a server that is %s, where nobody new goes before the others', async (_what, over) => {
    await server(1, over)
    await server(2)
    await placed('d1')
    expect(told(await open())).toBe('d1')
    expect(told(await resume())).toBe('d1')
    expect(told(await open(BOB))).toBe('d2')
    const { heldUntil, usedAt } = await row(`d1:${ALICE.sid}`)
    expect(heldUntil!.getTime()).toBeGreaterThan(Date.now() + 2.9 * MIN)
    expect(usedAt).not.toBeNull()
  })

  it('never opens a second server for an application that its own does not have', async () => {
    await server(1, { publishedApps: null })
    await server(2)
    await placed('d1')
    // With the server: it may be off, and never get the application.
    expect(await open()).toMatchObject({ ok: false, code: 'app_not_ready', server: { id: 'd1', vmid: 28601 } })
    expect(told(await resume())).toBe('d1')
  })

  it('says apps_unavailable while its server is missing, and leaves the reservation to end', async () => {
    await server(1, { state: 'error', error: 'vm_missing' })
    await server(2)
    await placed('d1', ALICE.sid, { usedAt: null, heldUntil: ago(-1) })
    const { heldUntil } = await row(`d1:${ALICE.sid}`)
    expect(await open()).toEqual({ ok: false, code: 'apps_unavailable' })
    expect((await row(`d1:${ALICE.sid}`)).heldUntil).toEqual(heldUntil)
  })

  it.each([
    ['is being destroyed', { state: 'deleting' }],
    ['failed for good', { state: 'error', error: 'rdp_role_failed' }],
  ])('gives another one when its server %s', async (_what, over) => {
    await server(1, over)
    await server(2)
    await placed('d1')
    expect(told(await resume())).toBe('signed_out')
    expect(told(await open())).toBe('d2')
    expect(await places()).toEqual([['d2', ALICE.sid]])
  })

  it('and when it is gone with its places', async () => {
    await server(1)
    await server(2, { serverSeenAt: ago(60) })
    expect(told(await open())).toBe('d1')
    await prismaTest.vdiDesktop.delete({ where: { id: 'd1' } })
    expect(await places()).toEqual([])
    expect(told(await open())).toBe('d2')
  })
})

describe('takePlace, for somebody whom the last look shows without a place', () => {
  // Their right went and came back: the row went with it, not their session.
  it.each([
    ['full', { serverInfo: info([ALICE.sid, ...Array.from({ length: 20 }, (_, i) => sidOf(i + 1))]) }],
    ['in maintenance', { maintenanceAt: ago(5), serverInfo: info([ALICE.sid]) }],
    ['silent', { serverSeenAt: ago(60), serverInfo: info([ALICE.sid]) }],
  ])('goes back to that server when it is %s, to open and to resume', async (_what, over) => {
    await server(1, over)
    await server(2)
    expect(told(await open())).toBe('d1')
    await prismaTest.vdiServerAccount.deleteMany()
    const r = await resume()
    expect(r).toMatchObject({ ok: true, server: { id: 'd1' }, account: { ours: false, admittedAt: null } })
    // It is in use: only a look can end it.
    await prismaTest.vdiServerAccount.updateMany({ data: { heldUntil: ago(1) } })
    await freeUnused()
    expect(await places()).toEqual([['d1', ALICE.sid]])
  })

  it('never gets a second one', async () => {
    await server(1, { publishedApps: null }, [ALICE.sid])
    await server(2)
    expect(await open()).toMatchObject({ code: 'app_not_ready', server: { id: 'd1' } })
    await change('d1', { state: 'error', error: 'vm_missing', publishedApps: HELD })
    expect(told(await open())).toBe('apps_unavailable')
    expect(told(await resume())).toBe('apps_unavailable')
    expect(await places()).toEqual([])
  })

  it('goes to the one seen last of two, and to none that is being destroyed or was just found off', async () => {
    await server(1, { serverSeenAt: ago(2) }, [ALICE.sid])
    await server(2, { serverSeenAt: ago(1) }, [ALICE.sid])
    await server(3, { state: 'deleting' }, [ALICE.sid])
    expect(told(await open(ALICE, { except: 'd2' }))).toBe('d1')
    await prismaTest.vdiServerAccount.deleteMany()
    expect(told(await resume())).toBe('d2')
  })
})

describe('takePlace, for somebody whose server hangs', () => {
  /** Tries again, half a minute later each time: the reservation is 30 s older. */
  const later = () => prismaTest.$executeRawUnsafe(`UPDATE "${testSchema}"."vdi_server_accounts" SET held_until = held_until - interval '30 seconds'`)

  it('leaves it once it has said nothing for a while, however often they try', async () => {
    await server(1)
    expect(told(await open())).toBe('d1')
    await server(2, {}, [sidOf(1)])
    for (let i = 0; i < 3; i++) { await later(); expect(told(await open())).toBe('d1') }
    await change('d1', { serverSeenAt: ago(6) })
    await later()
    expect(told(await open())).toBe('d2')
    expect(await places()).toEqual([['d2', ALICE.sid]])
  })

  it('takes the one it leaves last when no other was seen lately either, however busy they are', async () => {
    await server(1, { serverSeenAt: ago(6) })
    await server(2, { serverSeenAt: ago(60) }, [sidOf(1), sidOf(2)])
    await placed('d1', ALICE.sid, { usedAt: null }, -1)
    expect(told(await open())).toBe('d2')
    expect(await places()).toEqual([['d2', ALICE.sid]])
    // Somebody new has left none.
    expect(told(await open(BOB))).toBe('d1')
  })

  it('has nothing to resume there, and gets it again when there is no other', async () => {
    await server(1, { serverSeenAt: ago(6) })
    expect(told(await open())).toBe('d1')
    expect(told(await open())).toBe('d1')
    expect(told(await resume())).toBe('signed_out')
  })

  it.each([
    ['their place was used', async () => { await prismaTest.vdiServerAccount.updateMany({ data: { usedAt: ago(1) } }) }],
    ['a portal has them connected', async () => { await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp', serverAccountId: `d1:${ALICE.sid}` } }) }],
  ])('stays there when %s: who knows what is open in it', async (_what, opened) => {
    await server(1, { serverSeenAt: ago(6) })
    await server(2)
    await placed('d1', ALICE.sid, { usedAt: null }, -1)
    await opened()
    expect(told(await open())).toBe('d1')
  })
})

describe('dropPlacesOf', () => {
  const shown = (id: string) => prismaTest.vdiDesktop.findUniqueOrThrow({ where: { id } })

  it('frees the places of a server that is off, and shows nobody there any more', async () => {
    await server(1, {}, [ALICE.sid, BOB.sid])
    await server(2, {}, [sidOf(7)])
    await placed('d1')
    await placed('d2', sidOf(7))
    const before = await shown('d1')
    await dropPlacesOf('d1')
    expect(await places()).toEqual([['d2', sidOf(7)]])
    const after = await shown('d1')
    // The rest of the look stands, and its age: this was not one.
    expect(after.serverInfo).toEqual({ ...(before.serverInfo as object), sessions: [] })
    expect(after.serverSeenAt).toEqual(before.serverSeenAt)
    expect((await shown('d2')).serverInfo).toMatchObject({ sessions: [{ sid: sidOf(7) }] })
  })

  it('leaves a server that was never looked at as it is', async () => {
    await server(1, { serverInfo: null, serverSeenAt: null })
    await dropPlacesOf('d1')
    expect(await shown('d1')).toMatchObject({ serverInfo: null, serverSeenAt: null })
  })

  it.each([
    ['has said nothing for a while', { serverSeenAt: ago(6) }],
    ['lacks the application', { publishedApps: null }],
  ])('lets its people go elsewhere when it %s, whoever asks and without a word about it', async (_what, over) => {
    await server(1, over, [ALICE.sid])
    await server(2, {}, [sidOf(1)])
    await placed('d1')
    await dropPlacesOf('d1')
    expect(told(await resume())).toBe('signed_out')
    expect(told(await open())).toBe('d2')
    expect(told(await open(ALICE, { except: 'd1' }))).toBe('d2')
    expect(await places()).toEqual([['d2', ALICE.sid]])
  })

  it('leaves `except` its use: the server was seen a moment ago, and a look may be recorded late', async () => {
    await server(1, {}, [ALICE.sid])
    await server(2, {}, [sidOf(1)])
    await dropPlacesOf('d1')
    expect(told(await open(BOB, { except: 'd1' }))).toBe('d2')
    await change('d1', { serverInfo: info([ALICE.sid]), serverSeenAt: new Date() })
    expect(told(await open(ALICE, { except: 'd1' }))).toBe('d2')
  })
})

describe('settlePlaces', () => {
  it('frees the place of somebody whom a look no longer shows, and of nobody else', async () => {
    await server(1)
    await server(2)
    await placed('d1')
    await placed('d1', BOB.sid)
    await placed('d2', sidOf(7))
    await settle('d1', [BOB.sid])
    expect(await places()).toEqual([['d1', BOB.sid], ['d2', sidOf(7)]])
    expect(await row(`d1:${ALICE.sid}`)).toMatchObject({ placeAt: null, heldUntil: null, usedAt: null, ours: true, admittedAt: expect.any(Date) })
  })

  it('frees nothing on a look asked before the end of the reservation', async () => {
    await server(1)
    await placed('d1', ALICE.sid, {}, -2)
    await settle('d1', [])
    await placed('d1', BOB.sid, {}, 1)
    await settle('d1', [], ago(2))
    expect(await places()).toHaveLength(2)
  })

  it('nor while a portal still has a session of that account', async () => {
    await server(1)
    await placed('d1')
    const portal = (id: string, over = {}) => prismaTest.vdiSession.create({ data: { id, desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp', serverAccountId: `d1:${ALICE.sid}`, ...over } })
    await portal('s0', { endedAt: ago(30) })
    await portal('s1')
    await settle('d1', [])
    expect(await places()).toHaveLength(1)
    await prismaTest.vdiSession.update({ where: { id: 's1' }, data: { endedAt: new Date() } })
    await settle('d1', [])
    expect(await places()).toEqual([])
  })

  it('leaves the place to somebody who connects between the question and its answer, whoever is first', async () => {
    await server(1)
    for (let i = 0; i < 10; i++) {
      await prismaTest.vdiServerAccount.deleteMany()
      await placed('d1')
      const askedAt = new Date()
      const [r] = await Promise.all([open(), settle('d1', [], askedAt)])
      expect(told(r)).toBe('d1')
      expect(await places()).toEqual([['d1', ALICE.sid]])
    }
  })

  it('gives a place back to a known account that a look shows, and to no stranger', async () => {
    await server(1)
    await account('d1')
    await settle('d1', [ALICE.sid, sidOf(500)])
    expect(await places()).toEqual([['d1', ALICE.sid]])
    // It is one that was used: only a look can end it.
    await prismaTest.vdiServerAccount.updateMany({ data: { heldUntil: ago(60) } })
    await freeUnused()
    expect(await places()).toHaveLength(1)
  })

  it('but not a second one: the first stands, unless its server is being destroyed', async () => {
    await server(1)
    await server(2)
    await account('d1')
    await placed('d2')
    await settle('d1', [ALICE.sid])
    expect(await places()).toEqual([['d2', ALICE.sid]])
    await change('d2', { state: 'deleting' })
    await settle('d1', [ALICE.sid])
    expect(await places()).toEqual([['d1', ALICE.sid]])
  })

  it('never ends in two places when a look and an opening come together', async () => {
    await server(1, { publishedApps: null })
    await server(2)
    for (let i = 0; i < 10; i++) {
      await prismaTest.vdiServerAccount.deleteMany()
      await account('d1')
      const [r] = await Promise.all([open(), settle('d1', [ALICE.sid])])
      expect(['d2', 'app_not_ready']).toContain(told(r))
      expect(await places()).toHaveLength(1)
    }
  })
})

describe('freeUnused', () => {
  it('frees a reservation that opened nothing once it is over, of a silent server too', async () => {
    await server(1, { serverSeenAt: ago(60) })
    await placed('d1', ALICE.sid, { usedAt: null }, 0.1)
    await placed('d1', BOB.sid, { usedAt: null }, -1)
    // Used: who knows whether Windows still has them.
    await placed('d1', sidOf(7))
    // Its session has opened, and nobody has marked it yet.
    await placed('d1', sidOf(8), { usedAt: null })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'alice', protocol: 'rdp', serverAccountId: `d1:${sidOf(8)}` } })
    await freeUnused()
    expect((await places()).map(p => p[1])).toEqual([BOB.sid, sidOf(7), sidOf(8)])
  })

  it('goes on with the other pools after one that fails, and says so', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await pool({ id: 'p2', name: 'other', type: 'apps' })
    await server(1)
    await server(2, { poolId: 'p2' })
    await placed('d1', ALICE.sid, { usedAt: null })
    await placed('d2', ALICE.sid, { usedAt: null, poolId: 'p2' })
    const transaction = vi.spyOn(prismaTest, '$transaction').mockRejectedValueOnce(new Error('deadlock detected'))
    await freeUnused()
    transaction.mockRestore()
    expect(await places()).toHaveLength(1)
    expect(log.mock.calls.flat().join()).toMatch(/pool p[12].*deadlock detected/)
    log.mockRestore()
  })

  it('leaves one that a look has shown there, though nobody marked it', async () => {
    await server(1)
    await placed('d1', ALICE.sid, { usedAt: null })
    await settle('d1', [ALICE.sid])
    await freeUnused()
    expect(await places()).toHaveLength(1)
  })
})

describe('what the broker says of an account', () => {
  it('can be said twice, and of a row that is gone', async () => {
    await server(1)
    await placed('d1', ALICE.sid, { usedAt: null })
    const id = `d1:${ALICE.sid}`
    for (let i = 0; i < 2; i++) await markUsed(id)
    expect((await row(id)).usedAt).not.toBeNull()
    for (let i = 0; i < 2; i++) await forgetAdmission(id)
    expect(await row(id)).toMatchObject({ admittedAt: null, ours: true, placeAt: expect.any(Date) })
    for (let i = 0; i < 2; i++) await dropPlacesOf('d1')
    expect(await row(id)).toMatchObject({ placeAt: null, heldUntil: null, usedAt: null })
    // Without a place there is nothing in use.
    await markUsed(id)
    expect((await row(id)).usedAt).toBeNull()
    await Promise.all([markUsed('gone'), forgetAdmission('gone'), dropPlacesOf('gone')])
  })
})

describe('a server that goes away while somebody opens a session on it', () => {
  const left = async () => [await prismaTest.vdiDesktop.count(), await prismaTest.vdiServerAccount.count(), await prismaTest.vdiSession.count()]

  it('with its pool, given up: both end', async () => {
    await server(1)
    const end = () => prismaTest.$transaction(tx => abandonVdiPools(tx, 'this connection', { connectionId: 'c1' }, ['p1']), ABANDON_TX)
    expect(await endDuringOpening(await placed('d1'), 'd1', end)).toEqual(['done', 'done'])
    expect(await left()).toEqual([0, 0, 0])
  })

  it('with its computer, forgotten: both end', async () => {
    await server(1, { state: 'deleting', error: 'ad_unreachable' })
    const apps = await prismaTest.vdiPool.findUniqueOrThrow({ where: { id: 'p1' } })
    expect(await endDuringOpening(await placed('d1'), 'd1', () => forgetComputers(apps, ['d1']))).toEqual(['done', 'done'])
    expect(await left()).toEqual([0, 0, 0])
  })
})

it('takes the places of several pools in one order, whatever the order they are given in', async () => {
  let second!: Promise<unknown>
  await prismaTest.$transaction(async tx => {
    await lockPlaces(tx, ['p1'])
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
    second = prismaTest.$transaction(other => lockPlaces(other, ['p2', 'p1', 'p2']))
    await waitingFor(pid, 1)
    // It waits for the first one, and holds no other meanwhile.
    expect(await withPlaces('p2', async () => 'free')).toBe('free')
  })
  await second
})
