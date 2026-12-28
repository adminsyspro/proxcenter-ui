/**
 * The applications a person may open: their own rights or those of a group of
 * their realm, in a pool that is on; and whether a server holds one as it is now.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))

const { appDigest, entitledApps, holds, newAlias } = await import('./apps')

const alice = { vdiUserId: 'alice', tenantId: 't1', realmId: 'r1', groups: [' CN=Editors,OU=Groups '] }

async function pool(id: string, over: Record<string, unknown> = {}) {
  await prismaTest.vdiPool.create({
    data: { id, tenantId: 't1', connectionId: 'c1', name: id, type: 'apps', templateVmid: 28600, templateNode: 'pve1', namePattern: `${id}-{n}`, minSize: 0, maxSize: 3, spareCount: 0, ...over },
  })
}

/** An application of `poolId`, open to alice herself unless `right` says otherwise. */
async function app(id: string, poolId = 'office', right: Record<string, unknown> = { vdiUserId: 'alice' }, over: Record<string, unknown> = {}) {
  await prismaTest.vdiApp.create({ data: { id, poolId, alias: newAlias(), name: id, path: `C:\\apps\\${id}.exe`, ...over } })
  await prismaTest.vdiAppEntitlement.create({ data: { id: `e-${id}`, appId: id, ...right } })
}

const open = async (p = alice) => (await entitledApps(p)).map(a => a.id)

beforeEach(async () => {
  await truncate(['vdi_pools', 'vdi_users', 'vdi_realms'])
  if (!(await prismaTest.connection.findUnique({ where: { id: 'c1' } }))) {
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id: 'c1', name: 'PVE', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: 'c1' } }),
    ])
  }
  await prismaTest.vdiRealm.create({ data: { id: 'r1', tenantId: 't1', kind: 'ldap', name: 'corp' } })
  await prismaTest.vdiRealm.create({ data: { id: 'r2', tenantId: 't1', kind: 'oidc', name: 'sso' } })
  for (const u of ['alice', 'bob']) await prismaTest.vdiUser.create({ data: { id: u, realmId: 'r1', tenantId: 't1', subject: u, email: `${u}@x` } })
  await pool('office')
})

describe('entitledApps', () => {
  it('gives the applications of the user and of their groups, by name, with their pool', async () => {
    await app('writer')
    await app('calc', 'office', { realmId: 'r1', groupRef: 'cn=editors,ou=groups' })
    await app('bobs', 'office', { vdiUserId: 'bob' })
    const apps = await entitledApps(alice)
    expect(apps.map(a => a.id)).toEqual(['calc', 'writer'])
    expect(apps[0].pool).toMatchObject({ id: 'office', type: 'apps' })
    expect(apps[0]).not.toHaveProperty('entitlements')
    // Read at each opening: the pictures of a whole tenant are not.
    expect(apps[0]).not.toHaveProperty('icon')
  })

  it('gives nothing for a group of the same name in another realm', async () => {
    await app('calc', 'office', { realmId: 'r2', groupRef: 'cn=editors,ou=groups' })
    expect(await open()).toEqual([])
    expect(await open({ ...alice, realmId: 'r2' })).toEqual(['calc'])
  })

  it('gives nothing of a paused pool, one being deleted, one of another tenant or of desktops, nor a disabled application', async () => {
    await pool('paused', { enabled: false })
    await pool('leaving', { deletingAt: new Date() })
    await pool('theirs', { tenantId: 't2' })
    await pool('desktops', { type: 'persistent' })
    for (const p of ['paused', 'leaving', 'theirs', 'desktops']) await app(`in-${p}`, p)
    await app('off', 'office', { vdiUserId: 'alice' }, { enabled: false })
    expect(await open()).toEqual([])
  })
})

describe('newAlias', () => {
  it('is pxc- and twelve hex digits, another each time', () => {
    const a = newAlias()
    expect(a).toMatch(/^pxc-[0-9a-f]{12}$/)
    expect(newAlias()).not.toBe(a)
  })
})

describe('appDigest', () => {
  const base = { path: 'C:\\a.exe', args: null as string | null, name: 'Editor' }

  it('is the same for the same application and changes with its path, arguments or name', () => {
    expect(appDigest({ ...base })).toBe(appDigest(base))
    for (const over of [{ path: 'C:\\b.exe' }, { args: '-n' }, { args: '' }, { name: 'Other' }]) expect(appDigest({ ...base, ...over })).not.toBe(appDigest(base))
  })

  it('never takes a text that moved from one field to the next for the same one', () => {
    expect(appDigest({ ...base, args: 'ab', name: 'c' })).not.toBe(appDigest({ ...base, args: 'a', name: 'bc' }))
    expect(appDigest({ ...base, path: 'x","y', args: 'z' })).not.toBe(appDigest({ ...base, path: 'x', args: 'y","z' }))
    expect(appDigest({ ...base, args: 'null' })).not.toBe(appDigest(base))
  })
})

describe('holds', () => {
  const app = { alias: 'pxc-000000000001', path: 'C:\\a.exe', args: null, name: 'Editor' }
  const server = (publishedApps: unknown) => ({ publishedApps: publishedApps as any })
  const entry = { digest: appDigest(app), present: true }

  it('is true for this very version, with its program there', () => {
    expect(holds(server({ [app.alias]: entry }), app)).toBe(true)
  })

  it('is false for a server never published, another version or a missing program', () => {
    expect(holds(server(null), app)).toBe(false)
    expect(holds(server({}), app)).toBe(false)
    expect(holds(server({ [app.alias]: entry }), { ...app, args: '-n' })).toBe(false)
    expect(holds(server({ [app.alias]: { ...entry, present: false } }), app)).toBe(false)
  })

  it.each([['a text', 'x'], ['a number', 3], ['a list', [entry]], ['a null entry', { [app.alias]: null }], ['a text entry', { [app.alias]: entry.digest }], ['a present that is no boolean', { [app.alias]: { ...entry, present: 'true' } }]])('is false for %s', (_what, stored) => {
    expect(holds(server(stored), app)).toBe(false)
  })
})
