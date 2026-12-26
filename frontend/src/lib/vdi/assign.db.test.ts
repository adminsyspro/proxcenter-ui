/**
 * roadmap#285: who gets which desktop. Entitled by user or by IdP group (case
 * ignored, LDAP DNs are), a persistent desktop is kept for good, and two
 * callers racing for the last free desktop never both get it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const { entitledPools } = await import('./entitlements')
const { assignDesktop, ensureDesktopAccess } = await import('./assign')

const alice = { vdiUserId: 'alice', tenantId: 't1', realmId: 'r1', groups: ['CN=VDI-Sales,OU=Groups,DC=lab'] }
const bob = { vdiUserId: 'bob', tenantId: 't1', realmId: 'r1', groups: [] as string[] }
const carol = { vdiUserId: 'carol', tenantId: 't1', realmId: 'r1', groups: [] as string[] }

async function seed() {
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 't1', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiRealm.create({ data: { id: 'r2', tenantId: 't1', kind: 'oidc', name: 'sso' } })
  for (const u of ['alice', 'bob', 'carol']) await prismaTest.vdiUser.create({ data: { id: u, realmId: 'r1', tenantId: 't1', subject: u, email: `${u}@x` } })
  const pool = (id: string, tenantId = 't1', enabled = true) => prismaTest.vdiPool.create({
    data: { id, tenantId, connectionId: 'c1', name: id, templateVmid: 28600, templateNode: 'pve1', namePattern: `${id}-{n}`, minSize: 1, maxSize: 3, spareCount: 1, enabled },
  })
  await pool('sales'); await pool('dev'); await pool('off', 't1', false); await pool('other', 't2')
  await prismaTest.vdiEntitlement.createMany({ data: [
    { id: 'e1', poolId: 'sales', realmId: 'r1', groupRef: 'cn=vdi-sales,ou=groups,dc=lab' },
    { id: 'e2', poolId: 'dev', vdiUserId: 'bob' },
    { id: 'e3', poolId: 'off', vdiUserId: 'alice' },
    { id: 'e4', poolId: 'other', vdiUserId: 'alice' },
  ] })
}

const desktop = (id: string, poolId: string, vmid: number, state = 'ready', assignedVdiUserId: string | null = null) =>
  prismaTest.vdiDesktop.create({ data: { id, poolId, vmid, node: 'pve1', name: id, state, assignedVdiUserId } })

beforeEach(async () => {
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms'])
  await seed()
})

describe('entitledPools', () => {
  it('matches a group entitlement whatever the case of the DN', async () => {
    expect((await entitledPools(alice)).map(p => p.id)).toEqual(['sales'])
  })

  it('binds a group entitlement to its realm: the same group name in another realm gives nothing', async () => {
    await prismaTest.vdiEntitlement.create({ data: { id: 'e9', poolId: 'dev', realmId: 'r1', groupRef: 'admins' } })
    expect((await entitledPools({ ...carol, realmId: 'r2', groups: ['admins'] })).map(p => p.id)).toEqual([])
    expect((await entitledPools({ ...carol, realmId: 'r1', groups: ['ADMINS'] })).map(p => p.id)).toEqual(['dev'])
  })

  it('matches the groups of the principal, not those stored on the VdiUser row', async () => {
    await prismaTest.vdiUser.update({ where: { id: 'bob' }, data: { groups: ['cn=vdi-sales,ou=groups,dc=lab'] } })
    expect((await entitledPools(bob)).map(p => p.id)).toEqual(['dev'])
    expect((await entitledPools({ ...bob, groups: ['CN=VDI-SALES,OU=GROUPS,DC=LAB'] })).map(p => p.id)).toEqual(['dev', 'sales'])
  })

  it('matches a user entitlement, never a disabled pool or a pool of another tenant', async () => {
    expect((await entitledPools(bob)).map(p => p.id)).toEqual(['dev'])
  })
})

describe('assignDesktop', () => {
  it('gives a ready desktop at the first connection and the same one afterwards', async () => {
    await desktop('d1', 'sales', 28611)
    await desktop('d2', 'sales', 28612)
    const first = await assignDesktop(alice, 'sales', 'novnc')
    expect(first.ok).toBe(true)
    const again = await assignDesktop(alice, 'sales', 'novnc')
    expect(again.ok === true && first.ok === true && again.desktop.id === first.desktop.id).toBe(true)
    // Only the first call hands the desktop out (the route audits it once).
    expect(first.ok === true && first.fresh).toBe(true)
    expect(again.ok === true && again.fresh).toBe(false)
    expect(await prismaTest.vdiDesktop.count({ where: { assignedVdiUserId: 'alice' } })).toBe(1)
  })

  it('does not hand a new desktop to a user whose own desktop is in error', async () => {
    await desktop('d1', 'sales', 28611, 'error', 'alice')
    await desktop('d2', 'sales', 28612)
    expect(await assignDesktop(alice, 'sales', 'novnc')).toEqual({ ok: false, reason: 'desktop_unavailable' })
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd2' } }))?.assignedVdiUserId).toBeNull()
  })

  it('refuses a pool the user is not entitled to', async () => {
    await desktop('d1', 'dev', 28611)
    expect(await assignDesktop(alice, 'dev', 'novnc')).toEqual({ ok: false, reason: 'not_entitled' })
  })

  it('says none_available when no desktop is ready', async () => {
    await desktop('d1', 'sales', 28611, 'provisioning')
    expect(await assignDesktop(alice, 'sales', 'novnc')).toEqual({ ok: false, reason: 'none_available' })
  })

  it('hands the last free desktop to one of two racing users only', async () => {
    await prismaTest.vdiEntitlement.create({ data: { id: 'e5', poolId: 'dev', vdiUserId: 'carol' } })
    await desktop('d1', 'dev', 28611)
    const [a, b] = await Promise.all([assignDesktop(bob, 'dev', 'novnc'), assignDesktop(carol, 'dev', 'novnc')])
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    expect([a, b].find(r => r.ok === false)).toEqual({ ok: false, reason: 'none_available' })
  })

  it('gives each of many users connecting at once a desktop of their own while ready ones remain', async () => {
    const users = Array.from({ length: 12 }, (_, i) => `u${i}`)
    for (const u of users) await prismaTest.vdiUser.create({ data: { id: u, realmId: 'r1', tenantId: 't1', subject: u, email: `${u}@x` } })
    for (let i = 0; i < 12; i++) await desktop(`d${i}`, 'sales', 28620 + i)
    const results = await Promise.all(users.map(u => assignDesktop({ ...alice, vdiUserId: u }, 'sales', 'novnc')))
    expect(results.filter(r => r.ok === false)).toEqual([])
    expect(new Set(results.map(r => (r.ok === true ? r.desktop.id : null))).size).toBe(12)
    expect(await prismaTest.vdiDesktop.count({ where: { state: 'ready', assignedVdiUserId: null } })).toBe(0)
  })

  it('never gives one user two desktops when the same user connects twice at once', async () => {
    await desktop('d1', 'sales', 28611)
    await desktop('d2', 'sales', 28612)
    await Promise.all([assignDesktop(alice, 'sales', 'novnc'), assignDesktop(alice, 'sales', 'novnc')])
    expect(await prismaTest.vdiDesktop.count({ where: { assignedVdiUserId: 'alice' } })).toBe(1)
    expect(await prismaTest.vdiDesktop.count({ where: { state: 'ready', assignedVdiUserId: null } })).toBe(1)
  })
})

describe('assignDesktop in a pool that offers rdp', () => {
  const FP = `sha256:${'ab:'.repeat(31)}ab`
  const rdpReady = (id: string, vmid: number, over: Record<string, unknown> = {}) =>
    prismaTest.vdiDesktop.create({ data: { id, poolId: 'sales', vmid, node: 'pve1', name: id, state: 'ready', rdpCertFingerprint: FP, ...over } })
  beforeEach(async () => { await prismaTest.vdiPool.update({ where: { id: 'sales' }, data: { protocols: ['novnc', 'rdp'] } }) })
  // The choice is random: enough desktops of the wrong kind to be caught by it.
  const decoys = async (make: (id: string, vmid: number) => Promise<unknown>) => { for (let i = 0; i < 8; i++) await make(`x${i}`, 28700 + i) }

  it('hands an rdp user a prepared desktop, whatever the others', async () => {
    await decoys((id, vmid) => desktop(id, 'sales', vmid))
    await rdpReady('good', 28611)
    expect(await assignDesktop(alice, 'sales', 'rdp')).toMatchObject({ ok: true, fresh: true, desktop: { id: 'good' } })
  })

  it('says desktop_not_prepared and assigns nothing when only unprepared desktops are free', async () => {
    await desktop('d1', 'sales', 28611)
    await rdpReady('halfway', 28612, { prepStep: 'stop' })
    expect(await assignDesktop(alice, 'sales', 'rdp')).toEqual({ ok: false, reason: 'desktop_not_prepared' })
    expect(await prismaTest.vdiDesktop.count({ where: { assignedVdiUserId: { not: null } } })).toBe(0)
  })

  it('says none_available when nothing at all is free', async () => {
    await rdpReady('taken', 28611, { state: 'assigned', assignedVdiUserId: 'bob' })
    expect(await assignDesktop(alice, 'sales', 'rdp')).toEqual({ ok: false, reason: 'none_available' })
  })

  it('gives the other protocols an unprepared desktop first, a prepared one when there is no other', async () => {
    await decoys((id, vmid) => rdpReady(id, vmid))
    await desktop('plain', 'sales', 28611)
    expect(await assignDesktop(alice, 'sales', 'novnc')).toMatchObject({ ok: true, desktop: { id: 'plain' } })
    expect(await assignDesktop({ ...alice, vdiUserId: 'bob' }, 'sales', 'spice')).toMatchObject({ ok: true, fresh: true })
  })

  it('keeps the desktop a user already has, prepared or not', async () => {
    await desktop('mine', 'sales', 28611, 'assigned', 'alice')
    await rdpReady('good', 28612)
    expect(await assignDesktop(alice, 'sales', 'rdp')).toMatchObject({ ok: true, fresh: false, desktop: { id: 'mine', rdpCertFingerprint: null } })
  })

  it('never gives anyone a desktop that carried the account of somebody', async () => {
    await rdpReady('carried', 28611, { windowsPasswordEnc: 'enc', windowsAccount: 'bob' })
    // An account of a domain leaves no password.
    await rdpReady('domain', 28612, { windowsAccount: 'bob' })
    await rdpReady('halfway', 28613, { windowsAccountSid: 'S-1-5-21-1-2-3-1104' })
    for (const protocol of ['rdp', 'novnc']) expect(await assignDesktop(alice, 'sales', protocol)).toEqual({ ok: false, reason: 'none_available' })
  })

  it('hands the last prepared desktop to one of two racing users only', async () => {
    await rdpReady('good', 28612)
    const results = await Promise.all(['alice', 'bob'].map(vdiUserId => assignDesktop({ ...alice, vdiUserId }, 'sales', 'rdp')))
    expect(results.filter(r => r.ok)).toHaveLength(1)
    expect(results.find(r => !r.ok)).toEqual({ ok: false, reason: 'none_available' })
  })
})

describe('ensureDesktopAccess', () => {
  it('finds the desktop of its user only', async () => {
    await desktop('d1', 'dev', 28611, 'assigned', 'bob')
    expect((await ensureDesktopAccess(bob, 'd1'))?.id).toBe('d1')
    expect(await ensureDesktopAccess(alice, 'd1')).toBeNull()
  })
})
