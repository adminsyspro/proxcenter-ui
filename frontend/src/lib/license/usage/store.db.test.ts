/** What the licences count, written with the VDI sessions themselves: nobody connected is missed, nobody counts twice. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: async () => 'a' }))

const { waitingFor } = await import('@/lib/vdi/__tests__/heldRows')
const { endSessionRow, openServerSessionRow, openSessionRow } = await import('@/lib/vdi/sessionState')
const { connectedPeople, purgeUsage, readUsage, recordPeople, recordPeopleNow, recordUsage, resetHighest, _pause } = await import('./store')

const today = () => new Date().toISOString().slice(0, 10)
const before = (days: number) => new Date(new Date(today()).getTime() - days * 86_400_000)
const peaks = async () => ({
  day: (await prismaTest.licenseUsageDay.findMany({ where: { kind: 'vdi' }, orderBy: { day: 'asc' } })).map(d => d.peak),
  highest: (await prismaTest.licenseUsagePeak.findFirst({ where: { kind: 'vdi' } }))?.peak ?? null,
})
const open = (desktop: string, user: string, id = `${desktop}-${user}`) => openSessionRow({ id, desktopId: desktop, vdiUserId: user, protocol: 'rdp' })

beforeEach(async () => {
  await truncate(['license_usage_days', 'license_usage_peaks', 'vdi_sessions', 'vdi_server_accounts', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms'])
  // A connection and its owner go together.
  await prismaTest.$transaction([
    prismaTest.connection.upsert({ where: { id: 'c1' }, update: {}, create: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
    prismaTest.providerConnection.upsert({ where: { connectionId: 'c1' }, update: {}, create: { connectionId: 'c1' } }),
  ])
  await prismaTest.vdiRealm.create({ data: { id: 'r1', kind: 'ldap', name: 'corp' } })
  for (const id of ['alice', 'bob', 'carol']) await prismaTest.vdiUser.create({ data: { id, realmId: 'r1', tenantId: 'default', subject: id, email: `${id}@x.test` } })
  const pool = { tenantId: 'default', connectionId: 'c1', templateVmid: 1, templateNode: 'pve1', minSize: 1, maxSize: 3, spareCount: 0 }
  await prismaTest.vdiPool.create({ data: { id: 'p1', name: 'desktops', namePattern: 'v-{n}', ...pool } })
  await prismaTest.vdiPool.create({ data: { id: 'apps', name: 'apps', namePattern: 's-{n}', type: 'apps', ...pool } })
  for (const [i, id] of ['d1', 'd2', 'd3'].entries()) await prismaTest.vdiDesktop.create({ data: { id, poolId: 'p1', vmid: 100 + i, node: 'pve1', name: id, state: 'assigned' } })
  await prismaTest.vdiDesktop.create({ data: { id: 's1', poolId: 'apps', vmid: 200, node: 'pve1', name: 's1', state: 'ready' } })
  await prismaTest.vdiServerAccount.create({ data: { id: 'a1', poolId: 'apps', desktopId: 's1', sid: 'S-1', accountName: 'alice', ours: true, placeAt: new Date(), usedAt: new Date() } })
})

describe('the people connected', () => {
  it('counts one person once, whatever the desktops and applications open', async () => {
    await open('d1', 'alice')
    await open('d2', 'alice')
    const opened = await openServerSessionRow({ poolId: 'apps', sid: 'S-1', vdiUserId: 'alice' }, { id: 'app', desktopId: 's1', vdiUserId: 'alice', protocol: 'rdp', serverAccountId: 'a1' }, () => true)
    expect(opened).toMatchObject({ session: { id: 'app' } })
    expect(await peaks()).toEqual({ day: [1], highest: 1 })
    await open('d3', 'bob')
    expect(await peaks()).toEqual({ day: [2], highest: 2 })
  })

  it('counts both of two people who connect at the same instant', async () => {
    const both: Promise<unknown>[] = []
    await prismaTest.$transaction(async tx => {
      // Both openings wrote their session, and wait to count.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('proxcenter.license_usage.vdi'))`
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      both.push(open('d1', 'alice'), open('d2', 'bob'))
      await waitingFor(pid, 2)
    }, { timeout: 15_000 })
    await Promise.all(both)
    expect(await peaks()).toEqual({ day: [2], highest: 2 })
  })

  it('lets a session open and end when it cannot be counted in time, and finds it later', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await prismaTest.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('proxcenter.license_usage.vdi'))`
      expect(await open('d1', 'alice')).toMatchObject({ id: 'd1-alice' })
      await open('d2', 'bob')
      expect(await endSessionRow('d2-bob', 'closed', new Date())).toBe(true)
    }, { timeout: 15_000 })
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
    expect(await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } })).toMatchObject({ state: 'in_use' })
    expect(await peaks()).toEqual({ day: [], highest: null })
    await recordPeopleNow()
    expect(await peaks()).toEqual({ day: [1], highest: 1 })
    _pause.end()
    await open('d3', 'carol')
    expect(await peaks()).toEqual({ day: [2], highest: 2 })
  })

  it('frees the place when the session ends, and keeps the level reached', async () => {
    await open('d1', 'alice')
    await open('d2', 'bob')
    expect(await endSessionRow('d2-bob', 'lost', new Date())).toBe(true)
    expect(await connectedPeople()).toBe(1)
    await open('d3', 'carol')
    expect(await peaks()).toEqual({ day: [2], highest: 2 })
  })

  it('counts in the new day those that the day before left connected', async () => {
    await open('d1', 'alice')
    await open('d2', 'bob')
    // Midnight passes: what was written is of yesterday.
    await prismaTest.licenseUsageDay.updateMany({ data: { day: before(1) } })
    await endSessionRow('d1-alice', 'closed', new Date())
    await endSessionRow('d2-bob', 'closed', new Date())
    expect((await peaks()).day).toEqual([2, 2])
  })

  it('writes nothing when the opening does not go through', async () => {
    await open('d1', 'alice')
    await expect(open('d2', 'bob', 'd1-alice')).rejects.toThrow()
    expect(await openServerSessionRow({ poolId: 'apps', sid: 'S-1', vdiUserId: 'bob' }, { id: 'app', desktopId: 's1', vdiUserId: 'bob', protocol: 'rdp', serverAccountId: 'a1' }, () => false)).toBe('elsewhere')
    expect(await peaks()).toEqual({ day: [1], highest: 1 })
  })

  it('writes a day when nobody comes', async () => {
    await prismaTest.$transaction(tx => recordPeople(tx))
    expect(await peaks()).toEqual({ day: [0], highest: 0 })
  })
})

describe('what is kept', () => {
  it('tells the kinds and the licences apart', async () => {
    await recordUsage('proxmox', 'primary', 7)
    await recordUsage('proxmox', 'msp-1', 3)
    await recordUsage('kubernetes', '', 9)
    expect((await readUsage('proxmox', 'primary', 6)).highest.peak).toBe(7)
    expect((await readUsage('proxmox', 'msp-1', 3)).days).toEqual([{ day: today(), peak: 3, licensed: null }])
    expect((await readUsage('kubernetes', '', 9)).highest.peak).toBe(9)
    expect((await readUsage('vdi', '', 0)).highest.peak).toBe(0)
  })

  it('reads a year at most, leaves out the days nobody measured, and what is counted now is of today', async () => {
    await prismaTest.licenseUsageDay.createMany({ data: [[365, 90], [364, 20], [3, 30]].map(([d, peak]) => ({ kind: 'vdi', scope: '', day: before(d), peak })) })
    const usage = await readUsage('vdi', '', 12)
    expect(usage.days).toEqual([
      { day: before(364).toISOString().slice(0, 10), peak: 20, licensed: null }, { day: before(3).toISOString().slice(0, 10), peak: 30, licensed: null }, { day: today(), peak: 12, licensed: null },
    ])
    expect(await purgeUsage()).toBe(0)
    await prismaTest.licenseUsageDay.create({ data: { kind: 'vdi', scope: '', day: before(366), peak: 5 } })
    expect(await purgeUsage()).toBe(1)
  })

  it('starts the highest level again from what is connected, and leaves the days alone', async () => {
    await open('d1', 'alice')
    await open('d2', 'bob')
    await endSessionRow('d2-bob', 'closed', new Date())
    expect(await resetHighest('vdi', '', 99)).toEqual({ before: 2, now: 1 })
    expect(await peaks()).toEqual({ day: [2], highest: 1 })
    expect((await prismaTest.licenseUsagePeak.findFirstOrThrow()).resetAt).not.toBeNull()
    await recordUsage('proxmox', 'primary', 7)
    expect(await resetHighest('proxmox', 'primary', 5)).toEqual({ before: 7, now: 5 })
    expect((await readUsage('proxmox', 'primary', 5)).highest.peak).toBe(5)
  })
})
