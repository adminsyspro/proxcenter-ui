/**
 * roadmap#285: the VDI tables. An entitlement names exactly one of a VDI user
 * or a group (CHECK in the migration), a VMID appears once per pool, a VDI user
 * is unique per realm, and the app user keeps no IdP group.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'

const now = new Date()

async function pool(id = 'p1') {
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    // A provider PVE connection and its provider_connections row are checked
    // together by a deferred trigger: one transaction.
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  return prismaTest.vdiPool.create({
    data: { id, tenantId: 'default', connectionId: 'c1', name: id, templateVmid: 28600, templateNode: 'pve1', namePattern: 'vdi-{n}', minSize: 1, maxSize: 3, spareCount: 1 },
  })
}

beforeEach(async () => {
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms', 'vdi_portals', 'vdi_broker_identity'])
  await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 'default', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 'alice', email: 'alice@example.com' } })
})

describe('VDI schema', () => {
  it('creates a persistent pool with the spec defaults', async () => {
    const p = await pool()
    expect(p).toMatchObject({ type: 'persistent', protocols: ['novnc', 'spice'], maxConcurrentPerNode: 2, enabled: true, lastError: null, vdcId: null })
  })

  it('drops the IdP groups column of the app users', async () => {
    const rows = await prismaTest.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'idp_groups'`
    expect(Number(rows[0].n)).toBe(0)
  })

  it('creates a VDI user with the defaults and no preferences', async () => {
    const u = await prismaTest.vdiUser.findUnique({ where: { id: 'u1' } })
    expect(u).toMatchObject({ groups: [], preferences: null, displayName: null, lastLoginAt: null, disabled: false })
    const realm = await prismaTest.vdiRealm.findUnique({ where: { id: 'r1' } })
    expect(realm).toMatchObject({ enabled: true })
  })

  it('reads preferences back as written', async () => {
    const prefs = { version: 1, favorites: ['d1'], view: 'grid', defaultProtocol: 'spice', theme: 'dark', locale: 'fr', highResolution: true }
    await prismaTest.vdiUser.update({ where: { id: 'u1' }, data: { preferences: prefs } })
    expect((await prismaTest.vdiUser.findUnique({ where: { id: 'u1' } }))?.preferences).toEqual(prefs)
  })

  it('accepts one subject in two realms and refuses it twice in a realm', async () => {
    await prismaTest.vdiRealm.create({ data: { id: 'r2', tenantId: 'default', kind: 'oidc', name: 'sso' } })
    await prismaTest.vdiUser.create({ data: { id: 'u2', realmId: 'r2', tenantId: 'default', subject: 'alice', email: 'a@example.com' } })
    await expect(prismaTest.vdiUser.create({ data: { id: 'u3', realmId: 'r1', tenantId: 'default', subject: 'alice', email: 'a@example.com' } })).rejects.toThrow()
  })

  it('refuses a realm name twice in a tenant', async () => {
    await expect(prismaTest.vdiRealm.create({ data: { id: 'r9', tenantId: 'default', kind: 'ldap', name: 'corp' } })).rejects.toThrow()
  })

  it('removes the VDI users with their realm', async () => {
    await prismaTest.vdiRealm.delete({ where: { id: 'r1' } })
    expect(await prismaTest.vdiUser.count()).toBe(0)
  })

  it('stores a portal and the broker identity, names unique', async () => {
    const p = await prismaTest.vdiPortal.create({ data: { id: 'po1', name: 'portal', publicKey: 'PEM' } })
    expect(p).toMatchObject({ allowedCidrs: [], enabled: true, lastSeenAt: null, lastVersion: null })
    await expect(prismaTest.vdiPortal.create({ data: { id: 'po2', name: 'portal', publicKey: 'PEM' } })).rejects.toThrow()
    const b = await prismaTest.vdiBrokerIdentity.create({ data: { certPem: 'c', keyEnc: 'k', fingerprint: 'f' } })
    expect(b.id).toBe('default')
  })

  it('refuses an entitlement naming both a user and a group', async () => {
    await pool()
    await expect(prismaTest.vdiEntitlement.create({ data: { id: 'e1', poolId: 'p1', vdiUserId: 'u1', groupRef: 'cn=vdi' } })).rejects.toThrow()
  })

  it('refuses an entitlement naming neither', async () => {
    await pool()
    await expect(prismaTest.vdiEntitlement.create({ data: { id: 'e2', poolId: 'p1' } })).rejects.toThrow()
  })

  it('refuses a group entitlement without a realm, and a user entitlement with one', async () => {
    await pool()
    await expect(prismaTest.vdiEntitlement.create({ data: { id: 'e5', poolId: 'p1', groupRef: 'cn=vdi' } })).rejects.toThrow()
    await expect(prismaTest.vdiEntitlement.create({ data: { id: 'e6', poolId: 'p1', vdiUserId: 'u1', realmId: 'r1' } })).rejects.toThrow()
  })

  it('accepts a user entitlement and a group entitlement', async () => {
    await pool()
    await prismaTest.vdiEntitlement.create({ data: { id: 'e3', poolId: 'p1', vdiUserId: 'u1' } })
    await prismaTest.vdiEntitlement.create({ data: { id: 'e4', poolId: 'p1', realmId: 'r1', groupRef: 'cn=vdi,ou=groups' } })
    expect(await prismaTest.vdiEntitlement.count({ where: { poolId: 'p1' } })).toBe(2)
  })

  it('refuses the same VMID twice in a pool', async () => {
    await pool()
    await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1' } })
    await expect(prismaTest.vdiDesktop.create({ data: { id: 'd2', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1b' } })).rejects.toThrow()
  })

  it('removes desktops, entitlements and sessions with their pool', async () => {
    await pool()
    await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1', state: 'assigned', assignedVdiUserId: 'u1' } })
    await prismaTest.vdiEntitlement.create({ data: { id: 'e3', poolId: 'p1', vdiUserId: 'u1' } })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'novnc' } })
    await prismaTest.vdiPool.delete({ where: { id: 'p1' } })
    expect(await prismaTest.vdiDesktop.count()).toBe(0)
    expect(await prismaTest.vdiEntitlement.count()).toBe(0)
    expect(await prismaTest.vdiSession.count()).toBe(0)
  })

  it('frees the desktop of a deleted VDI user', async () => {
    await pool()
    await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1', state: 'assigned', assignedVdiUserId: 'u1' } })
    await prismaTest.vdiUser.delete({ where: { id: 'u1' } })
    expect((await prismaTest.vdiDesktop.findUnique({ where: { id: 'd1' } }))?.assignedVdiUserId).toBeNull()
  })

  it('removes the sessions of a deleted VDI user and keeps the portal id', async () => {
    await pool()
    await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1' } })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'novnc', portalId: 'po1' } })
    expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))?.portalId).toBe('po1')
    await prismaTest.vdiUser.delete({ where: { id: 'u1' } })
    expect(await prismaTest.vdiSession.count()).toBe(0)
  })
})

describe('migration vdi_network_security', () => {
  it('starts a pool without networks and a desktop without key source nor key step', async () => {
    expect((await pool()).desktopNetworks).toEqual([])
    const d = await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1' } })
    expect(d).toMatchObject({ sshHostKeySource: null, hostKeyStep: null, hostKeyStepAt: null })
  })

  it('removes the portal-realm links with their portal and with their realm', async () => {
    await prismaTest.vdiRealm.create({ data: { id: 'r2', tenantId: 'default', kind: 'oidc', name: 'sso' } })
    for (const id of ['po1', 'po2']) {
      await prismaTest.vdiPortal.create({ data: { id, name: id, publicKey: 'PEM', realms: { create: [{ realmId: 'r1' }, { realmId: 'r2' }] } } })
    }
    await prismaTest.vdiPortal.delete({ where: { id: 'po1' } })
    await prismaTest.vdiRealm.delete({ where: { id: 'r1' } })
    expect(await prismaTest.vdiPortalRealm.findMany()).toEqual([{ portalId: 'po2', realmId: 'r2' }])
  })

  it('keeps what works today: existing keys are first-use ones, existing portals serve every existing realm', async () => {
    await pool()
    await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1', sshHostKey: 'SHA256:abc' } })
    await prismaTest.vdiDesktop.create({ data: { id: 'd2', poolId: 'p1', vmid: 28602, node: 'pve1', name: 'vdi-2' } })
    await prismaTest.vdiRealm.create({ data: { id: 'r2', tenantId: 'default', kind: 'oidc', name: 'sso' } })
    for (const id of ['po1', 'po2']) await prismaTest.vdiPortal.create({ data: { id, name: id, publicKey: 'PEM' } })

    // The two data statements of the migration, run again on these rows. Raw
    // SQL ignores the adapter's schema: qualify the tables with the test one.
    const sql = readFileSync(join(__dirname, '../../../prisma/migrations/20261224120000_vdi_network_security/migration.sql'), 'utf8')
    const statements = sql.split(';').map(x => x.replace(/^--.*$/gm, '').trim()).filter(x => /^(UPDATE|INSERT)/.test(x))
    expect(statements).toHaveLength(2)
    for (const st of statements) await prismaTest.$executeRawUnsafe(st.replace(/(UPDATE|INTO|FROM|JOIN) "(vdi_\w+)"/g, `$1 "${testSchema}"."$2"`))

    const desktops = await prismaTest.vdiDesktop.findMany({ orderBy: { id: 'asc' }, select: { sshHostKeySource: true } })
    expect(desktops.map(d => d.sshHostKeySource)).toEqual(['first_use', null])
    const links = await prismaTest.vdiPortalRealm.findMany()
    expect(links.map(l => `${l.portalId}:${l.realmId}`).sort()).toEqual(['po1:r1', 'po1:r2', 'po2:r1', 'po2:r2'])
  })
})
