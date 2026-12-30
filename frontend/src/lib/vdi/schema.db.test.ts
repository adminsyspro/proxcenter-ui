/**
 * roadmap#285: the VDI tables. An entitlement names exactly one of a VDI user
 * or a group (CHECK in the migration), a VMID appears once per pool, a VDI user
 * is unique per realm, and the app user keeps no IdP group.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'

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
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms', 'vdi_portals', 'vdi_broker_identity', 'vdi_tenant_networks', 'vdi_template_builds', 'vdi_templates', 'vdi_domain_tenants', 'vdi_domains'])
  await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 'default', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiUser.create({ data: { id: 'u1', realmId: 'r1', tenantId: 'default', subject: 'alice', email: 'alice@example.com' } })
})

describe('VDI schema', () => {
  it('creates a persistent pool with the spec defaults', async () => {
    const p = await pool()
    expect(p).toMatchObject({ type: 'persistent', protocols: ['rdp'], maxConcurrentPerNode: 2, enabled: true, lastError: null, vdcId: null })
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
    const prefs = { version: 1, favorites: ['d1'], view: 'grid', theme: 'dark', locale: 'fr', highResolution: true }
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
  it('starts a pool without networks', async () => {
    expect((await pool()).desktopNetworks).toEqual([])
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

  it('keeps what works today: existing portals serve every existing realm', async () => {
    await prismaTest.vdiRealm.create({ data: { id: 'r2', tenantId: 'default', kind: 'oidc', name: 'sso' } })
    for (const id of ['po1', 'po2']) await prismaTest.vdiPortal.create({ data: { id, name: id, publicKey: 'PEM' } })

    // The statement of the migration that links them, run again on these rows (its other
    // one writes a column vdi_drop_ssh removed). Raw SQL ignores the adapter's schema:
    // qualify the tables with the test one.
    const sql = readFileSync(join(__dirname, '../../../prisma/migrations/20261224120000_vdi_network_security/migration.sql'), 'utf8')
    const statements = sql.split(';').map(x => x.replace(/^--.*$/gm, '').trim()).filter(x => x.startsWith('INSERT'))
    expect(statements).toHaveLength(1)
    await prismaTest.$executeRawUnsafe(statements[0].replace(/(INTO|FROM|JOIN) "(vdi_\w+)"/g, `$1 "${testSchema}"."$2"`))

    const links = await prismaTest.vdiPortalRealm.findMany()
    expect(links.map(l => `${l.portalId}:${l.realmId}`).sort()).toEqual(['po1:r1', 'po1:r2', 'po2:r1', 'po2:r2'])
  })
})

describe('migration vdi_rdp', () => {
  it('starts a desktop with nothing prepared and no Windows account', async () => {
    await pool()
    const d = await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1' } })
    expect(d).toMatchObject({ prepStep: null, prepStepAt: null, rdpCertFingerprint: null, machineSid: null, windowsAccount: null, windowsPasswordEnc: null })
  })

  it('starts a session with its credentials unread', async () => {
    await pool()
    await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1' } })
    const s = await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'rdp' } })
    expect(s.credentialsReadAt).toBeNull()
  })

  it('removes the VDI networks and template builds of a deleted tenant, and no other', async () => {
    const ids = ['rdp-gone', 'rdp-kept']
    await prismaTest.tenant.deleteMany({ where: { id: { in: ids } } })
    for (const id of ids) {
      await prismaTest.tenant.create({ data: { id, slug: id, name: id, operatingModel: 'msp', createdAt: now, updatedAt: now } })
      await prismaTest.vdiTenantNetworks.create({ data: { tenantId: id, networks: ['10.0.0.0/24'] } })
      await makeBuild({ id, tenantId: id, step: 'copy' })
    }

    await prismaTest.tenant.delete({ where: { id: 'rdp-gone' } })

    expect((await prismaTest.vdiTenantNetworks.findMany()).map(n => n.tenantId)).toEqual(['rdp-kept'])
    expect((await prismaTest.vdiTemplateBuild.findMany()).map(b => b.tenantId)).toEqual(['rdp-kept'])
    expect((await prismaTest.vdiTemplate.findMany()).map(t => t.tenantId)).toEqual(['rdp-kept'])
    await prismaTest.tenant.delete({ where: { id: 'rdp-kept' } })
  })
})

describe('versions of a template', () => {
  beforeEach(async () => {
    await prismaTest.tenant.upsert({ where: { id: 'default' }, update: {}, create: { id: 'default', name: 'Default', slug: 'default', createdAt: now, updatedAt: now } as any })
    await pool()
  })

  it('has each number once in a template, and keeps the template while a version is there', async () => {
    await makeBuild({ id: 'b1', step: 'done' })
    await makeBuild({ id: 'b2', templateId: 'b1', version: 2, step: 'done' })
    await expect(makeBuild({ id: 'b3', templateId: 'b1', version: 2, step: 'copy' })).rejects.toMatchObject({ code: 'P2002' })
    await expect(prismaTest.vdiTemplate.delete({ where: { id: 'b1' } })).rejects.toMatchObject({ code: 'P2003' })
  })

  it('has one update of a pool at a time, and keeps those that are over', async () => {
    await makeBuild({ id: 'b1', step: 'done' })
    const update = (id: string, state: string) => prismaTest.vdiPoolUpdate.create({ data: { id, poolId: 'p1', buildId: 'b1', version: 1, fromVmid: 28600, startAt: now, state, createdBy: 'admin' } })
    await update('u1', 'done')
    await update('u2', 'running')
    await expect(update('u3', 'scheduled')).rejects.toMatchObject({ code: 'P2002' })
    await prismaTest.vdiPoolUpdate.update({ where: { id: 'u2' }, data: { state: 'cancelled' } })
    await update('u3', 'scheduled')
    await expect(update('u4', 'odd')).rejects.toThrow(/vdi_pool_updates_state_check/)

    await prismaTest.vdiTemplateBuild.delete({ where: { id: 'b1' } })
    expect((await prismaTest.vdiPoolUpdate.findMany()).map(u => u.buildId)).toEqual([null, null, null])
    await prismaTest.vdiPool.delete({ where: { id: 'p1' } })
    expect(await prismaTest.vdiPoolUpdate.count()).toBe(0)
  })
})

describe('migration vdi_domains', () => {
  const domain = (id = 'dom1', name = 'Corp') => prismaTest.vdiDomain.create({
    data: {
      id, name, dnsName: 'corp.example.com', netbiosName: 'CORP', controllers: ['dc1.corp.example.com', 'dc2.corp.example.com'],
      bindUser: 'svc-vdi@corp.example.com', bindPasswordEnc: 'enc', computersOu: 'OU=VDI,DC=corp,DC=example,DC=com',
    },
  })
  const desktop = () => prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1' } })

  it('keeps a pool on the automatic account and a desktop outside any domain', async () => {
    expect((await pool()).domainId).toBeNull()
    expect(await desktop()).toMatchObject({ adObjectGuid: null, adController: null, adJoinedAt: null, windowsAccountSid: null })
  })

  it('stores a domain, controllers in order, names unique', async () => {
    const d = await domain()
    expect(d).toMatchObject({ caPem: null, controllers: ['dc1.corp.example.com', 'dc2.corp.example.com'] })
    await expect(domain('dom2')).rejects.toThrow()
  })

  it('refuses to delete a domain a pool uses, and deletes it once unused', async () => {
    await pool()
    await domain()
    await prismaTest.vdiPool.update({ where: { id: 'p1' }, data: { domainId: 'dom1' } })
    await expect(prismaTest.vdiDomain.delete({ where: { id: 'dom1' } })).rejects.toThrow()
    expect((await prismaTest.vdiPool.findUnique({ where: { id: 'p1' } }))?.domainId).toBe('dom1')
    await prismaTest.vdiPool.delete({ where: { id: 'p1' } })
    await prismaTest.vdiDomain.delete({ where: { id: 'dom1' } })
    expect(await prismaTest.vdiDomain.count()).toBe(0)
  })

  it('removes a loan with its domain and with its tenant, and nothing else', async () => {
    const ids = ['ad-gone', 'ad-kept']
    await prismaTest.tenant.deleteMany({ where: { id: { in: ids } } })
    for (const id of ids) await prismaTest.tenant.create({ data: { id, slug: id, name: id, operatingModel: 'msp', createdAt: now, updatedAt: now } })
    await domain()
    await domain('dom2', 'Other')
    for (const domainId of ['dom1', 'dom2']) {
      for (const tenantId of ids) await prismaTest.vdiDomainTenant.create({ data: { domainId, tenantId } })
    }

    await prismaTest.tenant.delete({ where: { id: 'ad-gone' } })
    await prismaTest.vdiDomain.delete({ where: { id: 'dom2' } })

    expect(await prismaTest.vdiDomainTenant.findMany()).toEqual([{ domainId: 'dom1', tenantId: 'ad-kept' }])
    expect(await prismaTest.vdiDomain.count()).toBe(1)
    await prismaTest.tenant.delete({ where: { id: 'ad-kept' } })
  })
})

describe('migration vdi_apps_pools', () => {
  it('leaves a pool and its desktop those of before', async () => {
    expect(await pool()).toMatchObject({ type: 'persistent', sessionsPerServer: null, licenseServer: null })
    const d = await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 28601, node: 'pve1', name: 'vdi-1' } })
    expect(d).toMatchObject({ maintenanceAt: null, licenseServer: null, serverSeenAt: null, serverInfo: null })
  })
})

describe('migration vdi_apps_catalogue', () => {
  const desktop = (id = 'd1', poolId = 'p1', vmid = 28601) => prismaTest.vdiDesktop.create({ data: { id, poolId, vmid, node: 'pve1', name: id } })
  const app = (id = 'a1', name = 'Editor', poolId = 'p1') => prismaTest.vdiApp.create({ data: { id, poolId, alias: `pxc-${id}`, name, path: 'C:\\apps\\editor.exe' } })
  const account = (id: string, desktopId: string, over: Record<string, unknown> = {}) =>
    prismaTest.vdiServerAccount.create({ data: { id, desktopId, poolId: 'p1', sid: 'S-1-5-21-1-2-3-1001', accountName: 'CORP\\alice', ours: true, ...over } })

  it('leaves a desktop with nothing published and a session with no application', async () => {
    await pool()
    expect(await desktop()).toMatchObject({ publishedApps: null, appsWrittenAt: null })
    const s = await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd1', vdiUserId: 'u1', protocol: 'rdp' } })
    expect(s).toMatchObject({ apps: [], serverAccountId: null })
  })

  it('starts an application enabled, its name and its alias unique', async () => {
    await pool()
    await pool('p2')
    expect(await app()).toMatchObject({ args: null, identity: null, icon: null, enabled: true })
    await expect(app('a2', 'Editor')).rejects.toThrow()
    await app('a3', 'Editor', 'p2')
    await expect(prismaTest.vdiApp.create({ data: { id: 'a4', poolId: 'p1', alias: 'pxc-a1', name: 'Other', path: 'C:\\a.exe' } })).rejects.toThrow()
  })

  it('holds an application right to exactly one of a user or a group of a realm, once', async () => {
    await pool()
    await app()
    const right = (id: string, data: Record<string, unknown>) => prismaTest.vdiAppEntitlement.create({ data: { id, appId: 'a1', ...data } })
    await expect(right('e1', {})).rejects.toThrow()
    await expect(right('e2', { vdiUserId: 'u1', realmId: 'r1', groupRef: 'g' })).rejects.toThrow()
    await expect(right('e3', { groupRef: 'g' })).rejects.toThrow()
    await expect(right('e4', { vdiUserId: 'u1', realmId: 'r1' })).rejects.toThrow()
    await right('e5', { vdiUserId: 'u1' })
    await right('e6', { realmId: 'r1', groupRef: 'g' })
    await expect(right('e7', { vdiUserId: 'u1' })).rejects.toThrow()
    await expect(right('e8', { realmId: 'r1', groupRef: 'g' })).rejects.toThrow()
  })

  it('removes the applications and their rights with their pool', async () => {
    await pool()
    await app()
    await prismaTest.vdiAppEntitlement.create({ data: { id: 'e1', appId: 'a1', vdiUserId: 'u1' } })
    await prismaTest.vdiPool.delete({ where: { id: 'p1' } })
    expect(await prismaTest.vdiApp.count()).toBe(0)
    expect(await prismaTest.vdiAppEntitlement.count()).toBe(0)
  })

  it('removes the rights on applications of a deleted user, and of a deleted realm', async () => {
    await pool()
    await app()
    await prismaTest.vdiAppEntitlement.createMany({ data: [{ id: 'e1', appId: 'a1', vdiUserId: 'u1' }, { id: 'e2', appId: 'a1', realmId: 'r1', groupRef: 'g' }] })
    await prismaTest.vdiUser.delete({ where: { id: 'u1' } })
    expect((await prismaTest.vdiAppEntitlement.findMany()).map(e => e.id)).toEqual(['e2'])
    await prismaTest.vdiRealm.delete({ where: { id: 'r1' } })
    expect(await prismaTest.vdiAppEntitlement.count()).toBe(0)
  })

  it('gives a person one place in a pool, and any number of accounts without one', async () => {
    await pool()
    await desktop()
    await desktop('d2', 'p1', 28602)
    await desktop('d3', 'p1', 28603)
    await account('c1', 'd1', { placeAt: now })
    await expect(account('c2', 'd2', { placeAt: now })).rejects.toThrow()
    await account('c2', 'd2')
    await account('c3', 'd3')
    await expect(prismaTest.vdiServerAccount.update({ where: { id: 'c3' }, data: { placeAt: now } })).rejects.toThrow()
  })

  it('keeps one account per SID on a server, and places of other pools apart', async () => {
    await pool()
    await pool('p2')
    await desktop()
    await desktop('d2', 'p2')
    await account('c1', 'd1', { placeAt: now })
    await expect(account('c2', 'd1')).rejects.toThrow()
    await account('c3', 'd2', { poolId: 'p2', placeAt: now })
  })

  it('takes the links of a deleted realm and leaves the account', async () => {
    await pool()
    await desktop()
    await account('c1', 'd1', { users: { create: { vdiUserId: 'u1' } } })
    expect(await prismaTest.vdiServerAccountUser.count()).toBe(1)
    await prismaTest.vdiRealm.delete({ where: { id: 'r1' } })
    expect(await prismaTest.vdiServerAccountUser.count()).toBe(0)
    expect(await prismaTest.vdiServerAccount.count()).toBe(1)
  })

  it('removes an account and its links with its server, and keeps a session without its account', async () => {
    await pool()
    await desktop()
    await desktop('d2', 'p1', 28602)
    await account('c1', 'd1', { users: { create: { vdiUserId: 'u1' } } })
    await prismaTest.vdiSession.create({ data: { id: 's1', desktopId: 'd2', vdiUserId: 'u1', protocol: 'rdp', serverAccountId: 'c1' } })
    await prismaTest.vdiDesktop.delete({ where: { id: 'd1' } })
    expect(await prismaTest.vdiServerAccount.count()).toBe(0)
    expect(await prismaTest.vdiServerAccountUser.count()).toBe(0)
    expect((await prismaTest.vdiSession.findUnique({ where: { id: 's1' } }))?.serverAccountId).toBeNull()
  })
})

describe('migration vdi_sessions_server_account_idx', () => {
  it('finds the sessions of an account without reading them all', async () => {
    const indexes = await prismaTest.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE schemaname = ${testSchema} AND tablename = 'vdi_sessions'`
    expect(indexes.filter(i => i.indexdef.endsWith('(server_account_id)'))).toHaveLength(1)
  })
})
